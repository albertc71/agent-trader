import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { claimStores } from '../../../environment.ts';
import { acquireEngineLock } from '../../../loop/engine-lock.ts';
import { NotSentError } from '../../errors.ts';
import { openJournal } from '../../../orders/journal.ts';
import { createRiskEngine } from '../../../risk/engine.ts';
import type { Plan, Proposal, StockInputs } from '../../../risk/engine.ts';
import { loadRiskConfig, DEFAULT_CONFIG_PATH } from '../../../risk/config.ts';
import { createSpendCap } from '../../../risk/spend.ts';
import { openRiskStore } from '../../../risk/store.ts';
import type { IbContract, IbGateway, IbOrder, IbOrderStatus } from './gateway.ts';
import { isGatewayStandIn } from './gateway-stand-in.ts';
import { bindOwnOrders, reconcileOwn } from './own-orders.ts';
import { createPaperIbkrBroker, MAX_UNITS_PER_ORDER } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import { isFreshIbkrAsk } from './quote-freshness.ts';
import type { IbkrAsk } from './quote-freshness.ts';
import { ibkrContractId, ibkrKey as ibkrKeyOf } from './venue.ts';
import { asLotLedger, openRecordedJournal } from './recorded-stores.ts';

// What keeps this engine apart from Demo and Real, as AGT-95 gives each engine its own: a data folder, a
// port, keys, an order journal, a risk store and an AI spend cap. Gateway signs in by hand, so the engine
// holds no key entry. The caps are Demo's percentages, read from the same file; the money they apply to
// is the paper account's simulated cash.
export const IBKR_PAPER_DEFAULTS = Object.freeze({
  dataDir: 'data-ibkr',
  port: 3002,
  riskConfig: 'config/risk.json',
  keyEntries: Object.freeze([] as string[]),
  owner: 'ibkr-recorded' as const,
});

export interface IbkrPaperEngineOptions {
  dataDir: string;
  gateway: IbGateway;
  account: string;
  clientId: number;
  baseCurrency: string;
  riskConfigPath?: string;
  now?: () => Date;
  protection?: 'unverified' | 'verified';
  // Lets a check stand in for verified ask provenance. Honoured only over a stand-in gateway.
  askGate?: (ask: IbkrAsk, nowMs: number) => boolean;
}

// What the caller still supplies for a buy: the market signals this engine has no IBKR source for, the
// day's plan, and the ask with its bid. Account, instrument, eligibility and size are read, not passed.
export interface IbkrBuyContext {
  // The contract the quote was taken for; it must be the proposal's own instrument, resolved by Gateway.
  conId: number;
  ask: IbkrAsk;
  bid: number;
  plan: Plan | null;
  signals: Pick<StockInputs, 'exchangeOpen' | 'currentlyTradable' | 'chartCondition' | 'entryMatch' | 'invalidated' | 'chartScreenedAt' | 'news'>;
}

// A real connection stays read-only: place and cancel refuse before they reach the Gateway, and only a
// what-if (which transmits nothing) passes. Writes go through only for a stand-in gateway.
export function fenceWrites(gateway: IbGateway): IbGateway {
  if (isGatewayStandIn(gateway)) return gateway;
  const refuse = async (): Promise<never> => { throw new NotSentError('IBKR orders are off for this engine'); };
  return Object.freeze({
    ...gateway,
    place: refuse,
    cancel: refuse,
    whatIf: (contract: IbContract, order: IbOrder) => order.whatIf === true ? gateway.whatIf(contract, order) : refuse(),
  }) as IbGateway;
}

export function createIbkrPaperEngine(options: IbkrPaperEngineOptions) {
  const { dataDir, clientId } = options;
  const gateway = fenceWrites(options.gateway);
  const now = options.now ?? (() => new Date());
  mkdirSync(dataDir, { recursive: true });
  const owner = IBKR_PAPER_DEFAULTS.owner;
  const paths = ['orders.sqlite', 'risk.sqlite', 'lots.sqlite'].map(name => join(dataDir, name));
  // The folder's one engine lock is taken before any store is read, so two starts cannot each stamp a
  // different store; the check then covers every database already in the folder, not only this engine's three.
  const lock = acquireEngineLock(dataDir);
  const opened: { close(): void }[] = [{ close: () => lock.release() }];
  try {
    const others = readdirSync(dataDir).filter(name => name.endsWith('.sqlite')).map(name => join(dataDir, name)).filter(path => !paths.includes(path));
    claimStores([...paths, ...others], owner);
    const session = createPaperSession(options.account);
    options.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
    options.gateway.onDisconnect(() => session.onDisconnect());
    const journal = openJournal(paths[0], now, { owner }); opened.push(journal);
    const riskStore = openRiskStore(paths[1], owner); opened.push(riskStore);
    const lots = openRecordedJournal(paths[2]); opened.push(lots);
    const config = loadRiskConfig(options.riskConfigPath ?? DEFAULT_CONFIG_PATH);
    const risk = createRiskEngine({ config, store: riskStore, haltFile: join(dataDir, 'HALT'), now });
    const spend = createSpendCap({ config, store: riskStore, now });
    const ledger = asLotLedger(lots);
    const broker = createPaperIbkrBroker({ gateway, session, clientId, baseCurrency: options.baseCurrency, protection: options.protection, ledger });

    const askGate = isGatewayStandIn(options.gateway) && options.askGate ? options.askGate : isFreshIbkrAsk;
    const refuse = (reason: string) => ({ admitted: false as const, reason });

    // Every buy passes the quote gate first, and the gate admits nothing until an ask's source time is
    // verified. Past it, the account, eligibility, instrument and quote are read here and bound to the
    // proposal's stock, never taken from the caller.
    async function buy(proposal: Proposal, context: IbkrBuyContext) {
      if (proposal.side !== 'buy') return refuse('IBKR paper engine only buys');
      if (!askGate(context.ask, now().getTime()) || context.ask.sourceTimeMs === null) return refuse('IBKR ask is not verified fresh');
      const token = session.begin();
      const step = async <T>(work: Promise<T>): Promise<T> => { session.assertCurrent(token); const value = await work; session.assertCurrent(token); return value; };
      const [eligibility] = await step(broker.eligibility([proposal.symbol]));
      const contract = await step(gateway.contractBySymbol(proposal.symbol));
      const summary = await step(gateway.accountSummary(['NetLiquidation']));
      const portfolio = await step(broker.portfolio());
      const positions = await step(gateway.positions());
      const working = await step(gateway.openOrderStatuses());
      if (!eligibility || eligibility.instrument !== proposal.instrument || !contract || contract.currency !== 'USD') return refuse('IBKR does not list this stock in dollars');
      // The quote belongs to the contract Gateway resolved for this symbol, which is the proposal's instrument.
      if (context.conId !== contract.conId || ibkrContractId(proposal.instrument) !== contract.conId) return refuse('IBKR quote is not for this stock');
      // Cash holds and exposure are complete only when every working order and every position is this journal's own.
      const ownOrders = new Set(ledger.intents().map(item => `${item.clientId}:${item.orderId}`));
      if (working.some(item => !ownOrders.has(`${item.clientId}:${item.orderId}`))) return refuse('IBKR has working orders this journal did not send');
      const ownLots = new Set(portfolio.positions.map(item => item.instrument));
      if (positions.some(item => item.account === options.account && item.pos !== 0 && !ownLots.has(ibkrKeyOf(item.conId)))) return refuse('IBKR holds a position this journal did not open');
      if (!eligibility.canOpen || eligibility.minimumCents === null || !Number.isSafeInteger(eligibility.minimumCents) || eligibility.minimumCents < 0 ||
          eligibility.maxUnits === null || !Number.isSafeInteger(eligibility.maxUnits) || eligibility.maxUnits < 1 || eligibility.maxUnits > MAX_UNITS_PER_ORDER) return refuse('IBKR eligibility is not usable');
      const net = summary.filter(row => row.tag === 'NetLiquidation' && row.currency === 'USD');
      const equity = net.length === 1 ? Number(net[0].value) : NaN;
      if (!Number.isFinite(equity) || equity <= 0) return refuse('IBKR account equity is not readable in dollars');
      const held = [];
      for (const position of portfolio.positions) {
        const row = positions.find(item => item.account === options.account && ibkrKeyOf(item.conId) === position.instrument);
        if (!row) return refuse('IBKR position value is not readable');
        held.push({ positionId: position.positionId, instrument: position.instrument, symbol: String(position.instrument), valueCents: Math.round(Math.abs(row.pos * row.avgCost) * 100) });
      }
      const input = {
        account: { at: now().toISOString(), equityCents: Math.floor(equity * 100), cashCents: portfolio.cashCents, heldOrders: portfolio.heldOrders, positions: held },
        plan: context.plan,
        stock: {
          ...context.signals, symbol: proposal.symbol, instrument: proposal.instrument, usdPerQuoteUnit: 1,
          quote: { instrument: proposal.instrument, ask: context.ask.ask, bid: context.bid, at: new Date(context.ask.sourceTimeMs).toISOString() },
          eligibility: { instrument: proposal.instrument, minimumCents: eligibility.minimumCents, maxUnits: eligibility.maxUnits, fractionalUnits: false },
        },
      };
      return { admitted: true as const, ...(await risk.placeBuy(journal, broker, proposal, input)) };
    }

    // Trusts the executions of this engine's own orders that Gateway reports, so lots and sales read them.
    async function reconcile(): Promise<number> {
      const token = session.begin();
      const open = await gateway.openOrderStatuses();
      const completed = await gateway.completedOrders();
      const statuses: IbOrderStatus[] = [...open, ...completed.filter(item => !open.some(other => other.orderId === item.orderId && other.clientId === item.clientId))];
      const executions = await gateway.executions();
      session.assertCurrent(token);
      bindOwnOrders(ledger, statuses);
      return reconcileOwn(options.account, executions, ledger);
    }

    // The shared order journal's own reconcile round, run against this engine's broker: it moves each unresolved
    // intent to what the lookups now say. Returns how many intents are still unresolved.
    async function settle(): Promise<number> { return (await journal.reconcile(broker)).length; }

    // The account as the engine's own broker reads it: cash less working buys, and the lots this journal owns.
    const readAccount = () => broker.portfolio();

    return Object.freeze({
      session, buy, reconcile, settle, readAccount, spend,
      // Simulated writes and the engine's raw parts exist only over a stand-in gateway, for checks.
      standIn: isGatewayStandIn(options.gateway) ? Object.freeze({ broker, risk, journal, riskStore, lots, config }) : null,
      close: () => { for (const item of opened.splice(0).reverse()) item.close(); },
    });
  } catch (error) {
    for (const item of [...opened].reverse()) item.close();
    throw error;
  }
}
