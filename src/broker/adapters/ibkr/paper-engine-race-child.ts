// Child process for paper-engine-race.test.ts: waits for a shared start time, then opens one store the way
// the named engine would and prints what happened.
import { join } from 'node:path';
import { openJournal } from '../../../orders/journal.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { openRecordedJournal } from './recorded-stores.ts';

const [kind, dir, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) { /* hold every child at the same start line */ }
const attempt = (name: string, open: () => { close(): void }) => {
  try { open().close(); return { name, ok: true }; } catch (error) { return { name, ok: false, error: error instanceof Error ? error.message : 'unknown' }; }
};
const results = kind === 'ibkr'
  ? [attempt('orders', () => openJournal(join(dir, 'orders.sqlite'), undefined, { owner: 'ibkr-recorded' })), attempt('risk', () => openRiskStore(join(dir, 'risk.sqlite'), 'ibkr-recorded'))]
  : kind === 'legacy'
    ? [attempt('orders', () => openJournal(join(dir, 'orders.sqlite'))), attempt('risk', () => openRiskStore(join(dir, 'risk.sqlite')))]
    : [attempt('lots', () => kind === 'recorded-journal' ? openRecordedJournal(join(dir, 'lots.sqlite')) : openJournal(join(dir, 'lots.sqlite')))];
console.log(JSON.stringify({ kind, results }));
