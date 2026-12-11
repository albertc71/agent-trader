import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openJournal } from '../../../orders/journal.ts';
import { createRiskEngine } from '../../../risk/engine.ts';
import type { CheckInputs, Proposal } from '../../../risk/engine.ts';
import { loadRiskConfig, DEFAULT_CONFIG_PATH } from '../../../risk/config.ts';
import { createSpendCap } from '../../../risk/spend.ts';
import { openRiskStore } from '../../../risk/store.ts';
import type { IbGateway } from './gateway.ts';
import { createPaperIbkrBroker } from './paper-broker.ts';
import { createPaperSession } from './paper-session.ts';
import { isFreshIbkrAsk } from './quote-freshness.ts';
import type { IbkrAsk } from './quote-freshness.ts';
import { openRecordedJournal } from './recorded-stores.ts';
import type { RecordedExecution } from './execution-reconciliation.ts';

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
}

export function createIbkrPaperEngine(options: IbkrPaperEngineOptions) {
  const { dataDir, gateway, clientId } = options;
  const now = options.now ?? (() => new Date());
  mkdirSync(dataDir, { recursive: true });
  const session = createPaperSession(options.account);
  gateway.onManagedAccounts(accounts => session.onManagedAccounts(accounts));
  gateway.onDisconnect(() => session.onDisconnect());

  const opened: { close(): void }[] = [];
  try {
    const owner = IBKR_PAPER_DEFAULTS.owner;
    const journal = openJournal(join(dataDir, 'orders.sqlite'), now, { owner }); opened.push(journal);
    const riskStore = openRiskStore(join(dataDir, 'risk.sqlite'), owner); opened.push(riskStore);
    const lots = openRecordedJournal(join(dataDir, 'lots.sqlite')); opened.push(lots);
    const config = loadRiskConfig(options.riskConfigPath ?? DEFAULT_CONFIG_PATH);
    const risk = createRiskEngine({ config, store: riskStore, haltFile: join(dataDir, 'HALT'), now });
    const spend = createSpendCap({ config, store: riskStore, now });
    const broker = createPaperIbkrBroker({
      gateway, session, clientId, baseCurrency: options.baseCurrency, protection: options.protection,
      ledger: { bindings: () => lots.bindings(), trustedExecutions: () => lots.trustedExecutions(), bind: binding => lots.addBinding(binding) },
    });

    // Every buy passes the quote gate first, and the gate admits nothing until an ask's source time is verified.
    async function buy(proposal: Proposal, inputs: Omit<CheckInputs, 'pending' | 'history'>, ask: IbkrAsk) {
      if (!isFreshIbkrAsk(ask, now().getTime())) return { admitted: false as const, reason: 'IBKR ask is not verified fresh' };
      return { admitted: true as const, ...(await risk.placeBuy(journal, broker, proposal, inputs)) };
    }

    // Trusts the executions of this engine's own orders that Gateway reports, so lots and sales read them.
    async function reconcile(): Promise<number> {
      session.assertConfirmed();
      const ours = new Set(lots.bindings().map(binding => `${binding.clientId}:${binding.orderId}`));
      const executions: RecordedExecution[] = (await gateway.executions())
        .filter(item => ours.has(`${item.clientId}:${item.orderId}`))
        .map(item => ({ account: item.account, clientId: item.clientId, orderId: item.orderId, permId: item.permId, contractId: item.conId, execId: item.execId, side: item.side, shares: item.shares }));
      lots.appendTrustedExecutions(options.account, executions);
      return executions.length;
    }

    return Object.freeze({
      session, broker, buy, reconcile, spend,
      // The engine's own parts, for checks and the operator commands that read them.
      parts: Object.freeze({ journal, risk, riskStore, lots, config }),
      close: () => { for (const item of opened.splice(0).reverse()) item.close(); },
    });
  } catch (error) {
    for (const item of [...opened].reverse()) item.close();
    throw error;
  }
}
