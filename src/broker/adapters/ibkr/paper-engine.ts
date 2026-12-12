import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { claimStores, storeOwner } from '../../../environment.ts';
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
import { bindOwnOrders, explainsAll, reconcileOwn, validatedExecutions } from './own-orders.ts';
import { createPaperIbkrBroker, MAX_UNITS_PER_ORDER, roundToTick } from './paper-broker.ts';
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
  // Inputs are judged before any file is created or stamped.
  const session = createPaperSession(options.account);
  const config = loadRiskConfig(options.riskConfigPath ?? DEFAULT_CONFIG_PATH);
  mkdirSync(dataDir, { recursive: true });
  const owner = IBKR_PAPER_DEFAULTS.owner;
  const paths = ['orders.sqlite', 'risk.sqlite', 'lots.sqlite'].map(name => join(dataDir, name));
  // The folder's one engine lock is taken before any store is read, so two starts cannot each stamp a
  // different store; the check then covers every database already in the folder, not only this engine's three.
  const lock = acquireEngineLock(dataDir);
  const opened: { close(): void }[] = [{ close: () => lock.release() }];
  try {
    // Other databases in the folder are looked at, never stamped: one that is not this engine's own refuses the folder.
    for (const path of readdirSync(dataDir).filter(name => name.endsWith('.sqlite')).map(name => join(dataDir, name)).filter(item => !paths.includes(item))) {
      const found = storeOwner(path);
      if (found !== null && found !== owner) throw new Error(`${path} belongs to a ${found === 'demo' ? 'Demo' : found} engine and this folder is not its own`);
    }
    claimStores(paths, owner);
    options.gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
    options.gateway.onDisconnect(() => session.onDisconnect());
    const journal = openJournal(paths[0], now, { owner }); opened.push(journal);
    const riskStore = openRiskStore(paths[1], owner); opened.push(riskStore);
    const lots = openRecordedJournal(paths[2]); opened.push(lots);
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
      // The write goes only through this broker view: it re-checks the buy's own connection token just before
      // the broker starts its request, so a reconnect since the reads above cannot slip through.
      const pinned = { ...broker, open: (...args: Parameters<typeof broker.open>) => { session.assertCurrent(token); return broker.open(...args); } } as typeof broker;
      // Each step is a thunk: it starts only while the buy's connection stands, and its result is used only if it still does.
      const step = async <T>(work: () => Promise<T>): Promise<T> => { session.assertCurrent(token); const value = await work(); session.assertCurrent(token); return value; };
      const [eligibility] = await step(() => broker.eligibility([proposal.symbol]));
      const contract = await step(() => gateway.contractBySymbol(proposal.symbol));
      // Cash, holds, lots, the venue's positions, working orders and equity come from one reading.
      const account = await step(() => broker.reading());
      if (!eligibility || eligibility.instrument !== proposal.instrument || !contract || contract.currency !== 'USD') return refuse('IBKR does not list this stock in dollars');
      // The quote belongs to the contract Gateway resolved for this symbol, which is the proposal's instrument.
      if (context.conId !== contract.conId || ibkrContractId(proposal.instrument) !== contract.conId) return refuse('IBKR quote is not for this stock');
      // The ask and bid are the ones Gateway gives for that contract now; the caller's labels must be the same figures.
      const quote = await step(() => gateway.quote(contract.conId));
      if (quote.conId !== contract.conId || quote.marketDataType !== 1 || quote.ask === null || quote.bid === null || !(quote.ask > 0) || !(quote.bid > 0) || quote.sourceTimeMs === null ||
          quote.ask !== context.ask.ask || quote.bid !== context.bid || quote.sourceTimeMs !== context.ask.sourceTimeMs ||
          !askGate({ marketDataType: quote.marketDataType, tickType: quote.tickType ?? -1, ask: quote.ask, sourceTimeMs: quote.sourceTimeMs }, now().getTime())) return refuse('IBKR ask is not the verified quote Gateway gave');
      // Cash holds and exposure are complete only when every working order and every position is this journal's own,
      // and no row of either contradicts another: a row is the journal's own by its full identity, never a bare number.
      if (!explainsAll(ledger, account.working)) return refuse('IBKR has working orders this journal did not send');
      const ownLots = new Map(account.positions.map(item => [item.instrument, item.units]));
      const here = account.venuePositions;
      if (here.some(item => !ownLots.has(ibkrKeyOf(item.conId)))) return refuse('IBKR holds a position this journal did not open');
      // The journal's units and the venue's must agree for every lot, or the exposure is not known.
      // Lots of one contract add up against the venue's one position for it.
      if (account.positions.some(item => item.instrument === null || item.units === null)) return refuse('IBKR position units are not readable');
      const lotUnits = new Map<string, number>();
      for (const item of account.positions) lotUnits.set(item.instrument!, (lotUnits.get(item.instrument!) ?? 0) + item.units!);
      if (here.some(row => lotUnits.get(ibkrKeyOf(row.conId)) !== row.pos) || [...lotUnits].some(([instrument, units]) => here.find(row => ibkrKeyOf(row.conId) === instrument)?.pos !== units)) return refuse('IBKR position units differ from this journal');
      if (!eligibility.canOpen || eligibility.minimumCents === null || !Number.isSafeInteger(eligibility.minimumCents) || eligibility.minimumCents < 0 ||
          eligibility.maxUnits === null || !Number.isSafeInteger(eligibility.maxUnits) || eligibility.maxUnits < 1 || eligibility.maxUnits > MAX_UNITS_PER_ORDER) return refuse('IBKR eligibility is not usable');
      const equity = account.equityDollars;
      if (equity === null || !(equity > 0)) return refuse('IBKR account equity is not readable in dollars');
      const held = [];
      // Held lots are valued at a live mark, as Demo values them, never at what they cost.
      for (const position of account.positions) {
        const row = here.find(item => ibkrKeyOf(item.conId) === position.instrument)!;
        const mark = await step(() => gateway.quote(row.conId));
        const price = mark.ask !== null && mark.ask > 0 ? mark.ask : mark.bid;
        // The mark has to be for this contract, finite, live and verified fresh by the same gate as the buy's ask.
        if (mark.conId !== row.conId || mark.marketDataType !== 1 || price === null || !Number.isFinite(price) || !(price > 0) ||
            mark.sourceTimeMs === null || !askGate({ marketDataType: mark.marketDataType, tickType: mark.tickType ?? -1, ask: price, sourceTimeMs: mark.sourceTimeMs }, now().getTime())) return refuse('IBKR has no live mark for a held position');
        held.push({ positionId: position.positionId, instrument: position.instrument, symbol: String(position.instrument), valueCents: Math.round(Math.abs(position.units! * price) * 100) });
      }
      // The caps judge the order that goes out: its limit is rounded down to a tick first, which keeps the dollar
      // ceilings but can cross the lower price band, and the gates then decide on that rounded limit.
      const increments = await step(() => gateway.priceIncrements(contract.conId));
      const limitRate = roundToTick(proposal.limitRate, increments, 'down');
      const input = {
        account: { at: now().toISOString(), equityCents: Math.floor(equity * 100), cashCents: account.cashCents, heldOrders: account.heldOrders, positions: held },
        plan: context.plan,
        stock: {
          ...context.signals, symbol: proposal.symbol, instrument: proposal.instrument, usdPerQuoteUnit: 1,
          quote: { instrument: proposal.instrument, ask: quote.ask, bid: quote.bid, at: new Date(quote.sourceTimeMs).toISOString() },
          eligibility: { instrument: proposal.instrument, minimumCents: eligibility.minimumCents, maxUnits: eligibility.maxUnits, fractionalUnits: false },
        },
      };
      // At dispatch the approved order's limit must already be a tick; a different one was not what the gates judged.
      const onTick = async (order: { limitRate: number }) => order.limitRate === roundToTick(order.limitRate, increments, 'down') ? null : 'IBKR order limit is not on a tick';
      return { admitted: true as const, ...(await risk.placeBuy(journal, pinned, { ...proposal, limitRate }, input, onTick)) };
    }

    // Trusts the executions of this engine's own orders that Gateway reports, so lots and sales read them.
    async function reconcile(pinnedToken?: number): Promise<number> {
      const token = pinnedToken ?? session.begin();
      const open = await gateway.openOrderStatuses();
      session.assertCurrent(token);
      const completed = await gateway.completedOrders();
      session.assertCurrent(token);
      // Every row is kept: statusOf refuses a pair whose rows disagree, so one source cannot hide another.
      const statuses: IbOrderStatus[] = [...open, ...completed];
      const executions = validatedExecutions(await gateway.executions());
      session.assertCurrent(token);
      bindOwnOrders(ledger, statuses);
      return reconcileOwn(options.account, executions, ledger);
    }

    // The shared order journal's own reconcile round, run against this engine's broker: it moves each unresolved
    // intent to what the lookups now say. Returns how many intents are still unresolved.
    // Every call and its result stay inside one connection: a lookup that returns after a reconnect throws before
    // the journal can write what it says, so a stale round changes nothing.
    const pinTo = (token: number) => Object.fromEntries(Object.entries(broker).map(([name, member]) => [name, typeof member !== 'function' ? member : async (...args: unknown[]) => {
      if (!session.isCurrent(token)) throw new Error('IBKR connection changed during the journal round');
      const result = await (member as (...inner: unknown[]) => unknown)(...args);
      if (!session.isCurrent(token)) throw new Error('IBKR connection changed during the journal round');
      return result;
    }])) as typeof broker;
    async function settle(pinnedToken?: number): Promise<number> {
      const token = pinnedToken ?? session.begin();
      const left = (await journal.reconcile(pinTo(token), () => session.assertCurrent(token))).length;
      session.assertCurrent(token);
      return left;
    }

    // One tick under one connection token: every step starts only while it stands, and the result is handed
    // back with the token so a caller publishes it only while the same connection still stands.
    async function tick() {
      const token = session.begin();
      const added = await reconcile(token);
      session.assertCurrent(token);
      const unresolved = await settle(token);
      session.assertCurrent(token);
      const account = await broker.portfolio();
      session.assertCurrent(token);
      return { token, added, unresolved, account };
    }

    // The account as the engine's own broker reads it: cash less working buys, and the lots this journal owns.
    const readAccount = () => broker.portfolio();

    return Object.freeze({
      session, buy, reconcile, settle, tick, readAccount, spend,
      // Simulated writes and the engine's raw parts exist only over a stand-in gateway, for checks.
      standIn: isGatewayStandIn(options.gateway) ? Object.freeze({ broker, risk, journal, riskStore, lots, config }) : null,
      close: () => { for (const item of opened.splice(0).reverse()) item.close(); },
    });
  } catch (error) {
    for (const item of [...opened].reverse()) item.close();
    throw error;
  }
}
