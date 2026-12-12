// Child process for paper-engine-race.test.ts: waits for a shared start time, then opens a store
// or appends an execution the way the named engine would and reports what happened.
import { join } from 'node:path';
import { openJournal } from '../../../orders/journal.ts';
import { openRiskStore } from '../../../risk/store.ts';
import { openRecordedJournal } from './recorded-stores.ts';

function attempt(name: string, run: () => void) {
  try {
    run();
    return { name, ok: true };
  } catch (error) {
    return { name, ok: false, error: error instanceof Error ? error.message : 'unknown' };
  }
}
const trustedFor = (correction: string) => ({ account: 'DU1234567', clientId: 3, orderId: 100, permId: 7100, contractId: 265598, execId: `0000e0d5.65a12345.01.${correction}`, side: 'BOT' as const, shares: 4 });

function prepare({ kind, dir }: { kind: string; dir: string }) {
  // Appenders open the ledger before the start line, so only the append itself is raced.
  const ledger = kind.startsWith('append-') ? openRecordedJournal(join(dir, 'lots.sqlite')) : null;
  process.once('message', ({ type, startAt }: { type: string; startAt: number }) => {
    if (type !== 'go') throw new Error('unexpected race signal');
    while (Date.now() < startAt) { /* Hold every child at the same start line despite staggered message delivery. */ }
    let results;
    if (ledger) {
      results = [attempt('append', () => {
        const row = trustedFor(kind.slice('append-'.length));
        try { ledger.appendTrustedExecutions('DU1234567', [row], [row]); }
        finally { ledger.close(); }
      })];
    } else if (kind === 'ibkr' || kind === 'legacy') {
      const owner = kind === 'ibkr' ? 'ibkr-recorded' : undefined;
      results = [
        attempt('orders', () => openJournal(join(dir, 'orders.sqlite'), undefined, { owner }).close()),
        attempt('risk', () => openRiskStore(join(dir, 'risk.sqlite'), owner).close()),
      ];
    } else {
      const open = kind === 'recorded-journal' ? openRecordedJournal : openJournal;
      results = [attempt('lots', () => open(join(dir, 'lots.sqlite')).close())];
    }
    process.once('message', prepare);
    process.send!({ kind, results });
  });
  process.send!('ready');
}

process.once('message', prepare);
