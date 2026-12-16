// The strategy lab from the command line. It reads files and writes the journal and registry; it
// never sends an order or reads a broker key.
//   npm run lab -- import <dataset folder>
//   npm run lab -- export-market --out <dataset folder> [--db data/market.sqlite] [--at <ISO time>]
//   npm run lab -- indicators <dataset folder> <symbol> [--last <n>]
//   npm run lab -- run <template.json> --dataset <folder> [--assume us.spreadBps=4 ...] [--seed <text>]
//                  [--is-permutations <n>] [--wf-permutations <n>] [--author <name>]
//   npm run lab -- keygen
//   npm run lab -- approve <trial number> --operator <name> --confirm
//   npm run lab -- registry
//   npm run lab -- parity <strategy id> --dataset <folder> [--data data]
//   npm run lab -- promote <strategy id> --operator <name> --confirm [--dataset <folder>]
//   npm run lab -- drift --dataset <folder>
// promote and drift judge a paper stage on the Demo journal under --data and a pilot or scale stage on
// the Real journal under --real-data (default data-real).
// Options: --journal <folder> (default journal), --registry <file> (default registry/approved.json),
// --ladder <file> (default registry/ladder.json), --venue <name> (default etoro), --stress <n> (default 2),
// --notional-usd <n> (default 50).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { MarketCosts } from '../src/broker/adapter.ts';
import { ETORO } from '../src/broker/adapters/etoro/venue.ts';
import { ENVIRONMENT_DEFAULTS, refuseRecordedIbkrStores } from '../src/environment.ts';
import { costLegs } from '../src/lab/backtest.ts';
import { importDataset, loadDataset } from '../src/lab/data.ts';
import type { Dataset } from '../src/lab/data.ts';
import { DEFAULT_OPTIONS } from '../src/lab/gates.ts';
import { atr, bollinger, directional, ema, rsi } from '../src/lab/indicators.ts';
import { readJournal } from '../src/lab/journal.ts';
import { exportMarket } from '../src/lab/market-export.ts';
import { stageDays } from '../src/lab/stage-evidence.ts';
import type { FillRow } from '../src/orders/journal.ts';
import { demoteForDrift, loadLadder, promote } from '../src/lab/ladder.ts';
import { parityReplay } from '../src/lab/parity.ts';
import type { ParityDay } from '../src/lab/ladder.ts';
import type { ApprovedEntry } from '../src/lab/registry.ts';
import { KEY_STORE } from '../src/keystore.ts';
import { approve, credentialKeys, generateOperatorKey, loadRegistry, PUBLIC_ENTRY } from '../src/lab/registry.ts';
import { parseTemplate } from '../src/lab/templates.ts';
import { costsFor, parseAssumptions } from '../src/lab/venues.ts';
import { runTrial } from '../src/lab/trial.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  dataset: { type: 'string' }, out: { type: 'string' }, db: { type: 'string', default: 'data/market.sqlite' }, at: { type: 'string' },
  last: { type: 'string', default: '5' }, assume: { type: 'string', multiple: true, default: [] }, seed: { type: 'string', default: 'agent-trader-lab' },
  'is-permutations': { type: 'string' }, 'wf-permutations': { type: 'string' }, author: { type: 'string', default: 'operator' },
  operator: { type: 'string' }, confirm: { type: 'boolean', default: false }, data: { type: 'string', default: ENVIRONMENT_DEFAULTS.demo.dataDir },
  'real-data': { type: 'string', default: ENVIRONMENT_DEFAULTS.real.dataDir },
  journal: { type: 'string', default: 'journal' }, registry: { type: 'string', default: join('registry', 'approved.json') }, ladder: { type: 'string', default: join('registry', 'ladder.json') },
  venue: { type: 'string', default: ETORO }, stress: { type: 'string', default: '2' }, 'notional-usd': { type: 'string', default: '50' } } });
const [command, ...rest] = positionals;

const whole = (text: string | undefined, name: string, fallback: number) => {
  const value = text === undefined ? fallback : Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a whole number`);
  return value;
};
const fixed = (value: number | null | undefined, places = 4) => (value === null || value === undefined ? 'unknown' : value.toFixed(places));

function gitHead(): string | null {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; }
}

async function keyring() {
  const { Entry } = await import('../src/keyring.ts');
  return Entry;
}

// The approved strategy replayed beside the live fills the order journal attributes to it.
function parityOf(entry: ApprovedEntry, dataset: Dataset, fills: FillRow[]) {
  const saved = entry.costs as { venue: string; notionalCents: number; assumed: Record<string, Partial<MarketCosts>> };
  return parityReplay(entry, dataset.securities, fills,
    market => costLegs(costsFor(saved.venue), market, saved.notionalCents, 1, saved.assumed[market] ?? {}));
}

const folders = () => ({ demo: values.data as string, real: values['real-data'] as string });
const tradingDays = (dataset: Dataset) => [...new Set(dataset.securities.flatMap(security => security.bars.map(bar => bar.date)))].sort();
// A refusal - an unmeasured cost, a file changed after import, a registry that fails its signature -
// is the command's answer, so it prints as one line rather than a stack trace.
process.on('uncaughtException', error => {
  console.error(`lab: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
});

switch (command) {
  case 'import': {
    const folder = rest[0];
    if (!folder) throw new Error('Name the dataset folder to import');
    const manifest = importDataset(folder);
    const delisted = manifest.securities.filter(security => security.delisted).length;
    console.log(`Imported ${manifest.securities.length} stocks (${delisted} delisted), ${manifest.securities.reduce((sum, s) => sum + s.bars, 0)} bars, ${manifest.firstDate ?? '-'} to ${manifest.lastDate ?? '-'}`);
    console.log(`Dataset digest ${manifest.digest}`);
    if (!manifest.survivorshipFree) console.log('WARNING: no delisted stock was accepted, so backtests on this dataset see only survivors');
    for (const item of manifest.quarantined) console.log(`QUARANTINED ${item.file}: ${item.reasons.slice(0, 5).join('; ')}${item.reasons.length > 5 ? `; and ${item.reasons.length - 5} more` : ''}`);
    break;
  }
  case 'export-market': {
    if (!values.out) throw new Error('--out names the dataset folder to write');
    refuseRecordedIbkrStores([values.db]);
    const { openMarketStore } = await import('../src/market/store.ts');
    const { WATCHLIST } = await import('../src/watchlist.ts');
    const store = openMarketStore(values.db);
    const written = exportMarket(store, WATCHLIST, values.at ? new Date(values.at) : new Date(), values.out);
    for (const item of written) console.log(`${item.symbol}: ${item.bars} daily bars`);
    console.log(`Wrote ${written.length} stocks to ${values.out}; run the lab import on it next`);
    break;
  }
  case 'indicators': {
    const [folder, symbol] = rest;
    const security = loadDataset(folder).securities.find(s => s.symbol === symbol);
    if (!security) throw new Error(`The dataset has no accepted stock ${symbol}`);
    const bars = security.bars;
    const closes = bars.map(bar => bar.close);
    const [atr14, rsi14, ema20, ema200, { adx, plusDi, minusDi }, bands] = [atr(bars, 14), rsi(closes, 14), ema(closes, 20), ema(closes, 200), directional(bars, 14), bollinger(closes, 20, 2)];
    console.log('date        close      ATR14    RSI14    ADX14    +DI14    -DI14    EMA20     EMA200    BB20 lower/middle/upper');
    for (let i = Math.max(0, bars.length - whole(values.last, '--last', 5)); i < bars.length; i++) {
      console.log([bars[i].date, fixed(bars[i].close, 2), fixed(atr14[i]), fixed(rsi14[i]), fixed(adx[i]), fixed(plusDi[i]), fixed(minusDi[i]), fixed(ema20[i]), fixed(ema200[i]),
        `${fixed(bands.lower[i])}/${fixed(bands.middle[i])}/${fixed(bands.upper[i])}`].join('  '));
    }
    break;
  }
  case 'run': {
    const file = rest[0];
    if (!file || !values.dataset) throw new Error('Name the template file and --dataset');
    const template = parseTemplate(JSON.parse(readFileSync(file, 'utf8')));
    const dataset = loadDataset(values.dataset);
    const venue = values.venue as string;
    const options = {
      ...DEFAULT_OPTIONS, stress: Number(values.stress), notionalCents: Math.round(Number(values['notional-usd']) * 100), assumedCosts: parseAssumptions(values.assume as string[]), seed: values.seed as string,
      inSamplePermutations: whole(values['is-permutations'], '--is-permutations', DEFAULT_OPTIONS.inSamplePermutations),
      walkForwardPermutations: whole(values['wf-permutations'], '--wf-permutations', DEFAULT_OPTIONS.walkForwardPermutations),
    };
    if (!(options.stress >= 1) || !(options.notionalCents > 0)) throw new Error('--stress must be at least 1 and --notional-usd above 0');
    const started = Date.now();
    const { stored, result: r } = runTrial({ journalDir: values.journal as string, template, dataset, venue, costs: costsFor(venue), options, author: values.author as string, gitHead: gitHead(), now: () => new Date() });

    console.log(`${stored.record.id} ${template.id}: ${stored.record.verdict} after ${((Date.now() - started) / 1000).toFixed(1)} s`);
    console.log(`Chosen settings: ${Object.entries(r.chosen).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    console.log(`Trials: ${stored.record.n_trials_before} before, ${r.combinations} in this search, n_trials_to_date ${stored.record.n_trials_to_date}`);
    for (const gate of r.gates) console.log(`${gate.pass ? 'PASS' : 'FAIL'} ${gate.name}: ${typeof gate.value === 'number' ? fixed(gate.value) : 'unknown'} (${gate.rule})${gate.detail ? ` - ${gate.detail}` : ''}`);
    console.log(`Sharpe ${fixed(r.info.sharpe, 2)} at x${options.stress} costs, ${fixed(r.info.sharpeUnstressed, 2)} at x1; minimum backtest length for this Sharpe over ${stored.record.n_trials_to_date} trials ${fixed(r.info.minBacktestYears, 1)} years`);
    if (!dataset.manifest.survivorshipFree) console.log('WARNING: survivors-only dataset; these figures are biased upward');
    console.log(`Written to ${stored.file}`);
    if (!r.pass) process.exitCode = 1;
    break;
  }
  case 'keygen': {
    const { publicKeyPem } = generateOperatorKey(await keyring());
    console.log(`Stored a new operator signing key and its public half (${PUBLIC_ENTRY}) in ${KEY_STORE}.`);
    console.log(publicKeyPem.trim());
    break;
  }
  case 'approve': {
    const seq = whole(rest[0], 'The trial number', 0);
    if (!values.operator?.trim()) throw new Error('--operator names who approves');
    if (!values.confirm) throw new Error('--confirm is required: an approved strategy may later be traded');
    const entry = approve({ registryPath: values.registry as string, journalDir: values.journal as string, seq, operator: values.operator.trim(), now: new Date() }, credentialKeys(await keyring()));
    console.log(`APPROVED ${entry.strategyId} by ${entry.operator}, journal record ${entry.journal.sha256.slice(0, 12)}; ${values.registry} signed again`);
    break;
  }
  case 'registry': {
    const entries = loadRegistry(values.registry as string, credentialKeys(await keyring()).publicKeyPem());
    const journal = readJournal(values.journal as string);
    console.log(`${values.registry}: signature good, ${entries.length} approved`);
    for (const entry of entries) {
      const record = journal[entry.journal.seq - 1];
      const intact = record && record.sha256 === entry.journal.sha256;
      console.log(`${entry.strategyId} approved ${entry.approvedAt} by ${entry.operator}; journal record ${intact ? 'unchanged' : 'MISSING OR CHANGED'}`);
    }
    break;
  }
  case 'parity': {
    const strategyId = rest[0];
    if (!strategyId || !values.dataset) throw new Error('Name the strategy id and --dataset');
    refuseRecordedIbkrStores([join(values.data, 'orders.sqlite')]);
    const entry = loadRegistry(values.registry as string, credentialKeys(await keyring()).publicKeyPem()).find(e => e.strategyId === strategyId);
    if (!entry) throw new Error(`${strategyId} is not in the signed registry`);
    const dataset = loadDataset(values.dataset);
    // Opening a journal creates an unstamped, Demo-owned file, so nothing is opened for a request refused above.
    const { openJournal } = await import('../src/orders/journal.ts');
    const orders = openJournal(join(values.data, 'orders.sqlite'), undefined, { recoverSaved: false });
    let report: ReturnType<typeof parityOf>;
    try {
      report = parityOf(entry, dataset, orders.fills(1_000_000));
    } finally {
      orders.close();
    }

    if (report.status === 'no-live-trades') {
      console.log(`${strategyId}: the order journal holds no live trade attributed to it; nothing to compare`);
      break;
    }
    console.log(`${strategyId} from ${report.from} to ${report.to}: ${report.matched} matched, ${report.liveOnly} live only, ${report.backtestOnly} backtest only; mean entry difference ${fixed(report.meanAbsEntryDiffBps, 2)} bps`);
    for (const row of report.rows) {
      const live = row.live ? `live ${row.live.entryPrice} -> ${row.live.exitPrice ?? 'open or closed by the venue'}` : 'no live trade';
      const bt = row.backtest ? `backtest ${row.backtest.entryPrice.toFixed(4)} -> ${row.backtest.exitPrice.toFixed(4)} (${row.backtest.reason} ${row.backtest.exitDate})` : 'no backtest trade';
      console.log(`${row.entryDate} ${row.symbol}: ${live}; ${bt}${row.entryDiffBps !== null ? `; entry ${row.entryDiffBps} bps` : ''}${row.exitDiffBps !== null ? `, exit ${row.exitDiffBps} bps` : ''}${row.sameExitDate === false ? ', exit on another day' : ''}`);
    }
    break;
  }
  case 'ladder': {
    const keys = credentialKeys(await keyring());
    const { events, stages } = loadLadder(values.ladder as string, keys.publicKeyPem());
    console.log(`${values.ladder}: chain and signatures good, ${events.length} events`);
    for (const [strategyId, at] of stages) console.log(`${strategyId}: ${at.stage} since ${at.since}`);
    break;
  }
  case 'promote': {
    const strategyId = rest[0];
    if (!strategyId) throw new Error('Name the strategy id to promote');
    if (!values.operator?.trim()) throw new Error('--operator names who promotes');
    if (!values.confirm) throw new Error('--confirm is required: a promoted strategy may later trade more, or with real money');
    const keys = credentialKeys(await keyring());
    const registry = loadRegistry(values.registry as string, keys.publicKeyPem());
    const entry = registry.find(e => e.strategyId === strategyId);
    let days: ParityDay[] = [];
    const at = loadLadder(values.ladder as string, keys.publicKeyPem()).stages.get(strategyId);
    if (entry && values.dataset && at && at.stage !== 'none') {
      const dataset = loadDataset(values.dataset);
      days = stageDays(at.stage, folders(), fills => parityOf(entry, dataset, fills), tradingDays(dataset));
    }
    const event = promote({ path: values.ladder as string, strategyId, operator: values.operator.trim(), now: new Date(), registry, days, judged: at?.stage ?? 'none' }, keys);
    console.log(`PROMOTED ${strategyId} from ${event.from} to ${event.to} by ${event.operator}: ${event.reason}`);
    if (event.to === 'pilot') console.log('Pilot trades real money only through the Real route, whose own switch, caps and first-order approvals still apply.');
    break;
  }
  case 'drift': {
    if (!values.dataset) throw new Error('Name --dataset: the drift check replays each strategy over it');
    const keys = credentialKeys(await keyring());
    const registry = loadRegistry(values.registry as string, keys.publicKeyPem());
    const dataset = loadDataset(values.dataset);
    for (const [strategyId, at] of loadLadder(values.ladder as string, keys.publicKeyPem()).stages) {
      if (at.stage === 'none') continue;
      const entry = registry.find(e => e.strategyId === strategyId);
      if (!entry) throw new Error(`${strategyId} is on the ladder but not in the signed registry`);
      let event: ReturnType<typeof demoteForDrift>;
      try {
        const days = stageDays(at.stage, folders(), fills => parityOf(entry, dataset, fills), tradingDays(dataset));
        event = demoteForDrift({ path: values.ladder as string, strategyId, now: new Date(), trial: entry.journal.sha256, days, judged: at.stage }, keys.publicKeyPem());
      } catch (error) {
        console.log(`${strategyId}: NOT CHECKED: ${error instanceof Error ? error.message : 'the drift check failed'}`);
        process.exitCode = 1;
        continue;
      }
      console.log(event ? `DEMOTED ${strategyId} from ${event.from} to ${event.to}: ${event.reason}` : `${strategyId}: stays at ${at.stage}`);
    }
    break;
  }
  default:
    console.log('Commands: import, export-market, indicators, run, keygen, approve, registry, parity, ladder, promote, drift');
    process.exitCode = command ? 1 : 0;
}
