import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Entry } from '../src/keyring.ts';
import { readTypesafeKey } from '../src/secrets.ts';
import { loadRiskConfig } from '../src/risk/config.ts';
import { createJevClient, createJevScreener } from '../src/jev/client.ts';
import { runCalibration } from '../src/jev/calibrate.ts';
import { readFeedPolicy } from '../src/market/feed-policy.ts';
import { acquireEngineLock } from '../src/loop/engine-lock.ts';
import type { CalibrationItem } from '../src/jev/calibrate.ts';

// Sweeps screening thresholds against generated examples; the result is not a real-world calibration.

interface Fixture {
  watchlist: string[];
  theses: Record<string, string>;
  items: CalibrationItem[];
}

const { values } = parseArgs({ options: { data: { type: 'string', default: 'data' }, fixture: { type: 'string' }, out: { type: 'string' } } });
mkdirSync(values.data, { recursive: true });
const lock = acquireEngineLock(values.data);
try {
const feedPolicy = readFeedPolicy(values.data);
if (feedPolicy.source === 'tiingo' && values.fixture) throw new Error('Licensed feed calibration accepts only the built-in generated fixture');

const key = readTypesafeKey(Entry, process.env);
if (!key) {
  throw new Error('TypeSafe API key missing (set TYPESAFE_API_KEY or run npm run keys:store-typesafe)');
}

const riskConfig = loadRiskConfig();
const fixturePath = values.fixture ?? fileURLToPath(new URL('../src/fixtures/jev-calibration-items.json', import.meta.url));
const outPath = values.out;
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture;

const client = createJevClient({ apiKey: key });
const screener = createJevScreener({ client });
const report = await runCalibration({
  screener,
  items: fixture.items,
  watchlist: fixture.watchlist,
  theses: fixture.theses,
  thresholds: {
    material: 0.5,
    contradicts: riskConfig.newsBlockScore,
    promo: riskConfig.newsBlockScore,
    escalate: riskConfig.escalateScore,
  },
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
for (const [name, entries] of Object.entries(report.sweep)) {
  const line = entries.map(e => `${e.threshold}:${e.confusion.tp}/${e.confusion.fp}/${e.confusion.tn}/${e.confusion.fn}`).join(' ');
  console.log(`sweep ${name} (tp/fp/tn/fn): ${line}`);
}
} finally { lock.release(); }
