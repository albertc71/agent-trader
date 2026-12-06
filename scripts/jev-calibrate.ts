import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Entry } from '@napi-rs/keyring';
import { readTypesafeKey } from '../src/secrets.ts';
import { createJevClient, createJevScreener } from '../src/jev/client.ts';
import { runCalibration } from '../src/jev/calibrate.ts';
import type { CalibrationItem } from '../src/jev/calibrate.ts';

// Runs Jev news-screening calibration against recorded real watchlist items and prints
// confusion counts, ticker agreement, and input token cost.

interface Fixture {
  watchlist: string[];
  theses: Record<string, string>;
  items: CalibrationItem[];
}

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : null;
}

const key = readTypesafeKey(Entry, process.env);
if (!key) {
  console.error('TypeSafe API key missing (set TYPESAFE_API_KEY or run npm run keys:store-typesafe)');
  process.exit(2);
}

const fixturePath = argValue('--fixture') ?? fileURLToPath(new URL('../src/fixtures/jev-calibration-items.json', import.meta.url));
const outPath = argValue('--out');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture;

const client = createJevClient({ apiKey: key });
const screener = createJevScreener({ client });
const report = await runCalibration({
  screener,
  items: fixture.items,
  watchlist: fixture.watchlist,
  theses: fixture.theses,
});

if (outPath) {
  writeFileSync(outPath, JSON.stringify(report, null, 2));
}

console.log(`Model: ${report.model}`);
console.log(`Items evaluated: ${report.itemsEvaluated}`);
console.log(`Input tokens: ${report.totalInputTokens} (US$${(report.totalCostMicros / 1_000_000).toFixed(6)})`);
console.log(`Ticker: agreed ${report.ticker.agreedCount}/${report.ticker.total}, exact ${report.ticker.exactMatchCount}/${report.ticker.total} (${(report.ticker.accuracy * 100).toFixed(1)}%)`);
for (const [name, c] of Object.entries(report.confusion)) {
  console.log(`${name}: tp=${c.tp} fp=${c.fp} tn=${c.tn} fn=${c.fn} acc=${(c.accuracy * 100).toFixed(1)}%`);
}
