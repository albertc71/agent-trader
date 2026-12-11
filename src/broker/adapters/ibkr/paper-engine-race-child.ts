// Child process for paper-engine-race.test.ts: waits for a shared start time, then opens one store the way
// the named engine would and prints what happened.
import { join } from 'node:path';
import { openJournal } from '../../../orders/journal.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { openRecordedJournal } from './recorded-stores.ts';

const [kind, dir, startAt] = process.argv.slice(2);
// Appenders open the ledger before the start line, so only the append itself is raced.
const ledger = kind.startsWith('append-') ? openRecordedJournal(join(dir, 'lots.sqlite')) : null;
while (Date.now() < Number(startAt)) { /* hold every child at the same start line */ }
const attempt = (name: string, open: () => { close(): void }) => {
  try { open().close(); return { name, ok: true }; } catch (error) { return { name, ok: false, error: error instanceof Error ? error.message : 'unknown' }; }
};
const trustedFor = (correction: string) => ({ account: 'DU1234567', clientId: 3, orderId: 100, permId: 7100, contractId: 265598, execId: `0000e0d5.65a12345.01.${correction}`, side: 'BOT' as const, shares: 4 });
const results = ledger
  ? [attempt('append', () => { const row = trustedFor(kind.slice('append-'.length)); ledger.appendTrustedExecutions('DU1234567', [row], [row]); return ledger; })]
  : kind === 'ibkr'
  ? [attempt('orders', () => openJournal(join(dir, 'orders.sqlite'), undefined, { owner: 'ibkr-recorded' })), attempt('risk', () => openRiskStore(join(dir, 'risk.sqlite'), 'ibkr-recorded'))]
  : kind === 'legacy'
    ? [attempt('orders', () => openJournal(join(dir, 'orders.sqlite'))), attempt('risk', () => openRiskStore(join(dir, 'risk.sqlite')))]
    : [attempt('lots', () => kind === 'recorded-journal' ? openRecordedJournal(join(dir, 'lots.sqlite')) : openJournal(join(dir, 'lots.sqlite')))];
console.log(JSON.stringify({ kind, results }));
