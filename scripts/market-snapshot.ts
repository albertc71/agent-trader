// Prints what the trader knows about each watchlist stock, built only from the SQLite file: the
// numbers worked out in code, the named buckets Jev reads and recent news with its age in minutes.
// With --replay it rebuilds every stored snapshot from the rows it saw and reports any that differ;
// one built under earlier calculation rules is counted apart and kept as saved. With --through it
// builds from the rows written up to that write-counter number, as a saved snapshot's cutoff names.
//   node scripts/market-snapshot.ts [--db data/market.sqlite] [--at <ISO time>] [--through <n>] [--replay]
import { parseArgs } from 'node:util';
import { openMarketStore } from '../src/market/store.ts';
import { buildSnapshot, replayOutcome } from '../src/market/snapshot.ts';
import { WATCHLIST } from '../src/watchlist.ts';
import { refuseRecordedIbkrStores } from '../src/environment.ts';

const { values } = parseArgs({ options: { db: { type: 'string', default: 'data/market.sqlite' }, at: { type: 'string' }, through: { type: 'string' }, replay: { type: 'boolean', default: false } } });
refuseRecordedIbkrStores([values.db]);
const store = openMarketStore(values.db);

if (values.replay) {
  let same = 0, differ = 0, earlier = 0;
  for (const stock of WATCHLIST) {
    for (const saved of store.snapshots(stock.symbol)) {
      const outcome = replayOutcome(store, stock, saved);
      if (outcome === 'same') same++;
      else if (outcome === 'earlier rules') earlier++;
      else { differ++; console.log(`DIFFERS ${stock.symbol} at ${saved.at}`); }
    }
  }
  console.log(`Replay: ${same} snapshots rebuilt the same, ${differ} differ, ${earlier} built under earlier calculation rules kept as saved and not compared`);
  if (differ > 0 || same === 0) process.exitCode = 1;
} else {
  const now = values.at ? new Date(values.at) : new Date();
  const round = (value: number | null, places = 2) => value === null ? '-' : value.toFixed(places);
  const through = values.through === undefined ? null : Number(values.through);
  if (through !== null && !Number.isSafeInteger(through)) throw new Error('--through takes a write-counter number');
  if (through !== null) console.log(`Built from the rows written up to ${through}`);
  for (const stock of WATCHLIST) {
    const s = through === null ? buildSnapshot(store, stock, now) : store.readThrough(through, () => buildSnapshot(store, stock, now));
    console.log(`\n${s.symbol} (${s.market}, instrument ${s.instrumentId ?? 'unresolved'}) at ${s.at}, session ${s.session}`);
    if (s.indicators) {
      const i = s.indicators;
      console.log(`  price ${round(i.price, 3)}  prior high ${round(i.priorHigh, 3)}  prior low ${round(i.priorLow, 3)}  prior close ${round(i.priorClose, 3)}`);
      console.log(`  20-day avg ${round(i.average20, 3)}  50-day avg ${round(i.average50, 3)}  ATR14 ${round(i.atr14, 3)}  day move ${round(i.dayMovePct)}% (${round(i.dayMoveAtr)} ATR)`);
      console.log(`  volume today ${i.volumeToday ?? '-'}  20-day avg volume ${round(i.averageVolume20, 0)}  ratio ${round(i.volumeRatio)} over ${i.volumeDays} sessions  gap ${round(i.gapAtr)} ATR  minutes since open ${i.minutesSinceOpen ?? '-'}  complete days ${i.completedDays}`);
    }
    if (s.buckets) console.log(`  buckets: ${Object.values(s.buckets).join('; ')}`);
    if (typeof s.news === 'string') console.log(`  news: ${s.news}`);
    else for (const item of s.news.slice(0, 5)) console.log(`  news ${item.ageMinutes} min (${item.age}): ${item.headline} [${item.publisher ?? '-'}]`);
    if (typeof s.filings !== 'string') for (const item of s.filings.slice(0, 3)) console.log(`  filing ${item.ageMinutes} min (${item.age}): ${item.headline}`);
  }
}
store.close();
