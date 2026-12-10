// The Ops monitor from the command line: a zero-token watchdog that reads the trading loop's files
// read-only and can only switch HALT or FLATTEN on (src/ops/monitor.ts).
//   npm run ops -- check            one reading, acting if a check has failed enough readings in a row
//   npm run ops -- watch [--every 60]  a reading every so many seconds until stopped
//   npm run ops -- status
// Options: --data <folder> (default data), --config <file> (default config/ops.json).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { applyActions, assess, loadState, parseOpsConfig, saveState } from '../src/ops/monitor.ts';
import { readOps } from '../src/ops/readings.ts';
import { openRiskStore } from '../src/risk/store.ts';
import { refuseRecordedIbkrStores } from '../src/environment.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string', default: 'data' }, config: { type: 'string', default: join('config', 'ops.json') }, every: { type: 'string', default: '60' } } });
refuseRecordedIbkrStores(['risk.sqlite', 'market.sqlite', 'loop.sqlite', 'orders.sqlite'].map(name => join(values.data, name)));
const config = parseOpsConfig(JSON.parse(readFileSync(values.config as string, 'utf8')));
const statePath = join(values.data as string, 'ops-state.json');

function tick() {
  const at = new Date();
  const failing = readOps(values.data as string, config, at);
  const result = assess(loadState(statePath), { at: at.toISOString(), failing }, config);
  let written: string[] = [];
  if (result.actions.length > 0) {
    const risk = openRiskStore(join(values.data as string, 'risk.sqlite'));
    try { written = applyActions(risk, result.actions, at); } finally { risk.close(); }
  }
  saveState(statePath, result.state);
  const line = failing.length === 0 ? 'all checks pass' : failing.map(f => `${f.check}: ${f.detail}`).join('; ');
  console.log(`${at.toISOString()} ${line}${written.length ? `; switched on ${written.join(' and ')}` : ''}`);
  for (const reason of result.reasons) console.log(`  ${reason}`);
}

switch (positionals[0]) {
  case 'check': tick(); break;
  case 'watch': {
    const every = Number(values.every);
    if (!Number.isInteger(every) || every < 10 || every > 3600) throw new Error('--every must be 10 to 3600 seconds');
    // One failed reading, such as a busy risk store, must not end the watch: the next reading
    // assesses again and retries the action.
    const guarded = () => { try { tick(); } catch (error) { console.error(`${new Date().toISOString()} reading failed: ${error instanceof Error ? error.message : String(error)}`); } };
    guarded();
    setInterval(guarded, every * 1000);
    break;
  }
  case 'status': {
    const state = loadState(statePath);
    console.log(`Last reading ${state.lastAt ?? 'never'}; failing streaks ${Object.entries(state.streaks).map(([c, n]) => `${c} ${n}`).join(', ')}; acts at ${config.threshold}`);
    break;
  }
  default:
    console.log('Commands: check, watch, status');
    process.exitCode = positionals[0] ? 1 : 0;
}