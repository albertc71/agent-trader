// The risk engine from the command line: show the limits and state, turn the kill switch on or off,
// try a proposal, mark equity, restart after a halt and keep the AI spend ledger. It sends no order.
//   npm run risk -- show
//   npm run risk -- switch on|off
//   npm run risk -- try proposal.json
//   npm run risk -- try-close close.json   (a position and its market: exchangeOpen, currentlyTradable)
//   npm run risk -- equity account.json
//   npm run risk -- restart <equity cents>
//   npm run risk -- spend allow <estimate US$> | spend record <US$> <purpose>
// Options: --data <folder> (default data), --config <file> (default config/risk.json),
// --now <ISO time> to evaluate at another time.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_PATH, describeRiskConfig, loadRiskConfig } from '../src/risk/config.ts';
import { openRiskStore } from '../src/risk/store.ts';
import { createRiskEngine } from '../src/risk/engine.ts';
import { createSpendCap } from '../src/risk/spend.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string', default: 'data' }, config: { type: 'string', default: DEFAULT_CONFIG_PATH }, now: { type: 'string' } } });
const [command, ...rest] = positionals;
const now = values.now ? () => new Date(values.now!) : () => new Date();
if (values.now && !Number.isFinite(now().getTime())) throw new RangeError('--now must be an ISO time');

const config = loadRiskConfig(values.config);
mkdirSync(values.data, { recursive: true });
const store = openRiskStore(join(values.data, 'risk.sqlite'));
const haltFile = join(values.data, 'HALT');
const engine = createRiskEngine({ config, store, haltFile, now });
const spend = createSpendCap({ config, store, now });
const dollars = (cents: number) => `US$${(cents / 100).toFixed(2)}`;
const readJson = (path: string | undefined) => { if (!path) throw new Error('A JSON file is required'); return JSON.parse(readFileSync(path, 'utf8')); };

function printEvents(count: number) {
  for (const event of engine.events(count).reverse()) {
    console.log(`  ${event.at} ${event.kind} gate ${event.gate} ${event.gateName} | ${event.symbol} | ${event.limit} | before ${dollars(event.beforeCents)} after ${dollars(event.afterCents)}`);
  }
}

switch (command) {
  case 'show': {
    console.log(`Risk limits from ${values.config}:`);
    for (const row of describeRiskConfig(config)) console.log(`  ${row.gate.padEnd(16)} ${row.label}: ${row.value}${row.unit.startsWith('%') ? '' : row.unit ? ' ' : ''}${row.unit}`);
    const switchState = engine.killSwitch();
    console.log(`Kill switch: ${switchState.on ? `ON (${switchState.reasons.join('; ')})` : 'off'}`);
    const loss = store.lossState();
    console.log(`Loss rules: day ${loss.day ?? '-'} start ${loss.dayStartCents === null ? '-' : dollars(loss.dayStartCents)}, peak ${loss.peakCents === null ? '-' : dollars(loss.peakCents)}, buys paused on ${loss.pausedDay ?? '-'}, halted ${loss.halted}`);
    console.log(`AI spend today: US$${(spend.spentToday() / 1e6).toFixed(4)} of US$${config.aiDailySpendCapUsd}`);
    console.log('Latest clamp journal rows:');
    printEvents(10);
    break;
  }
  case 'switch': {
    if (rest[0] !== 'on' && rest[0] !== 'off') throw new Error('Use switch on or switch off');
    engine.setKillSwitch(rest[0] === 'on', 'the command line');
    const switchState = engine.killSwitch();
    console.log(`Kill switch: ${switchState.on ? `ON (${switchState.reasons.join('; ')})` : 'off'}`);
    break;
  }
  case 'try': {
    const input = readJson(rest[0]);
    const verdict = engine.check(input.proposal, { account: input.account, stock: input.stock, plan: input.plan ?? null, pending: input.pending ?? [] });
    console.log(`Proposal: ${input.proposal.side} ${input.proposal.symbol} ${dollars(input.proposal.notionalCents)} limit ${input.proposal.limitRate}`);
    for (const clamp of verdict.clamps) console.log(`  clamp gate ${clamp.gate} ${clamp.gateName}: ${clamp.limit}, ${dollars(clamp.beforeCents)} -> ${dollars(clamp.afterCents)}`);
    if (verdict.approved) console.log(`APPROVED cost ${dollars(verdict.costCents)}: ${JSON.stringify(verdict.order)} leverage ${config.leverage}`);
    else console.log(`BLOCKED at gate ${verdict.gate} ${verdict.gateName}: ${verdict.reason}`);
    break;
  }
  case 'try-close': {
    const input = readJson(rest[0]);
    const verdict = engine.checkClose(input.position, input.market);
    console.log(`Close: ${input.position?.symbol} position ${input.position?.positionId}`);
    console.log(verdict.approved ? 'APPROVED close' : `BLOCKED at gate ${verdict.gate}: ${verdict.reason}`);
    break;
  }
  case 'equity': {
    const account = readJson(rest[0]);
    const state = engine.markEquity(account);
    console.log(`Equity ${dollars(account.equityCents)}: day ${state.day} start ${dollars(state.dayStartCents!)}, peak ${dollars(state.peakCents!)}, drawdown ${(state.drawdownBps / 100).toFixed(2)}%, buys paused on ${state.pausedDay ?? '-'}, halted ${state.halted}`);
    if (state.closeAll.length > 0) console.log(`Close all: ${state.closeAll.map(item => `${item.symbol} position ${item.positionId}`).join(', ')}`);
    break;
  }
  case 'restart': {
    engine.restart(Number(rest[0]));
    console.log(`Restarted: halt cleared, peak set to ${dollars(Number(rest[0]))}`);
    break;
  }
  case 'spend': {
    const micros = Math.round(Number(rest[1]) * 1_000_000);
    if (rest[0] === 'allow') {
      const result = spend.allowPlanningCall(micros);
      console.log(result.allowed ? `ALLOWED: US$${(result.spentMicros! / 1e6).toFixed(4)} spent today` : `REFUSED: ${result.reason}`);
    } else if (rest[0] === 'record') {
      spend.record(micros, rest[2] ?? 'planning call');
      console.log(`Recorded US$${(micros / 1e6).toFixed(4)}; US$${(spend.spentToday() / 1e6).toFixed(4)} spent today`);
    } else throw new Error('Use spend allow <US$> or spend record <US$> <purpose>');
    break;
  }
  default:
    throw new Error('Commands: show, switch, try, try-close, equity, restart, spend');
}
store.close();
