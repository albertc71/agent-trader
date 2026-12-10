// The risk engine from the command line: show the limits and state, turn the kill switch on or off,
// try a proposal, mark equity, restart after a halt and keep the AI spend ledger. It sends no order.
//   npm run risk -- show
//   npm run risk -- switch on|off
//   npm run risk -- flatten on|off   (block buys, cancel the app's resting orders, close every position)
//   npm run risk -- try proposal.json
//   npm run risk -- try-close close.json   (a position and its market: exchangeOpen, currentlyTradable)
//   npm run risk -- equity account.json
//   npm run risk -- restart <equity cents>
//   npm run risk -- spend reserve <most US$> [purpose] | spend settle <reservation> <US$> | spend record <US$> <purpose>
// try and try-close are previews: they print the verdict and the rows a live check would write, and
// then discard those writes, so a preview spends no daily order and moves no loss state. Like a live
// check they read the order journal's closes and open times for the churn brakes. Gate 2 takes the
// exchange's state from the file's exchangeOpen alone; the trading loop's check also reads the
// exchange's calendar hours, at the check and again before the write, which a preview does not.
// Options: --data <folder> (default data), --config <file> (default config/risk.json),
// --now <ISO time> to evaluate at another time.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_PATH, describeRiskConfig, loadRiskConfig } from '../src/risk/config.ts';
import { londonDate, openRiskStore } from '../src/risk/store.ts';
import { createRiskEngine } from '../src/risk/engine.ts';
import { createSpendCap } from '../src/risk/spend.ts';
import { openJournal } from '../src/orders/journal.ts';
import { refuseRecordedIbkrStores } from '../src/environment.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string', default: 'data' }, config: { type: 'string', default: DEFAULT_CONFIG_PATH }, now: { type: 'string' } } });
const [command, ...rest] = positionals;
const now = values.now ? () => new Date(values.now!) : () => new Date();
if (values.now && !Number.isFinite(now().getTime())) throw new RangeError('--now must be an ISO time');

refuseRecordedIbkrStores([join(values.data, 'risk.sqlite'), join(values.data, 'orders.sqlite')]);
const config = loadRiskConfig(values.config);
mkdirSync(values.data, { recursive: true });
const store = openRiskStore(join(values.data, 'risk.sqlite'));
const haltFile = join(values.data, 'HALT');
const engine = createRiskEngine({ config, store, haltFile, now });
const spend = createSpendCap({ config, store, now });
const dollars = (cents: number) => `US$${(cents / 100).toFixed(2)}`;
// The saved pause day is history once the London day has moved on, so buys are paused only when it is today.
const pauseStatus = (pausedDay: string | null) => `buys ${pausedDay === londonDate(now()) ? 'PAUSED today' : 'not paused today'} (last pause ${pausedDay ?? '-'})`;
const readJson =(path: string | undefined) => { if (!path) throw new Error('A JSON file is required'); return JSON.parse(readFileSync(path, 'utf8')); };
// The order journal beside the risk store, opened as a reader so a running engine's sends are left as
// they are. A data folder with no journal yet has no closes and no open times.
function withJournal<T>(read: (journal: ReturnType<typeof openJournal> | null) => T): T {
  const path = join(values.data, 'orders.sqlite');
  if (!existsSync(path)) return read(null);
  const journal = openJournal(path, now, { recoverSaved: false });
  try { return read(journal); } finally { journal.close(); }
}

function printEvents(count: number, events = engine.events(count)) {
  for (const event of [...events].reverse()) {
    console.log(`  ${event.at} ${event.kind} gate ${event.gate} ${event.gateName} | ${event.symbol} | ${event.limit} | before ${dollars(event.beforeCents)} after ${dollars(event.afterCents)}`);
  }
}

switch (command) {
  case 'show': {
    console.log(`Risk limits from ${values.config}:`);
    for (const row of describeRiskConfig(config)) console.log(`  ${row.gate.padEnd(16)} ${row.label}: ${row.value}${row.unit.startsWith('%') ? '' : row.unit ? ' ' : ''}${row.unit}`);
    const switchState = engine.killSwitch();
    console.log(`Kill switch: ${switchState.on ? `ON (${switchState.reasons.join('; ')})` : 'off'}`);
    const flattenState = engine.flatten();
    console.log(`Flatten: ${!flattenState.readable ? 'state cannot be read (buys blocked)' : flattenState.on ? `ON (set by ${flattenState.by} at ${flattenState.at})` : 'off'}`);
    const loss = store.lossState();
    console.log(`Loss rules: day ${loss.day ?? '-'} start ${loss.dayStartCents === null ? '-' : dollars(loss.dayStartCents)}, high-water mark ${loss.peakCents === null ? '-' : dollars(loss.peakCents)}, drawdown measured from ${loss.drawdownPeakCents === null ? '- (no earlier reading)' : dollars(loss.drawdownPeakCents)}, ${pauseStatus(loss.pausedDay)}, halted ${loss.halted}`);
    console.log(`Orders approved today: ${store.ordersApprovedOn(londonDate(now()))} of ${config.maxOrdersPerDay}, forced closes not counted`);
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
  case 'flatten': {
    if (rest[0] !== 'on' && rest[0] !== 'off') throw new Error('Use flatten on or flatten off');
    engine.setFlatten(rest[0] === 'on', 'the command line');
    const state = engine.flatten();
    console.log(`Flatten: ${state.on ? `ON (set by ${state.by} at ${state.at}); a running agent-trader cancels its resting orders and closes every position on its next tick` : 'off'}`);
    break;
  }
  case 'try': {
    const input = readJson(rest[0]);
    const before = engine.events(1)[0]?.seq ?? 0;
    const { verdict, rows } = withJournal(journal => store.preview(() => {
      const verdict = engine.check(input.proposal, { account: input.account, stock: input.stock, plan: input.plan ?? null, pending: input.pending ?? [] },
        journal ? since => journal.tradeHistory(since) : null);
      return { verdict, rows: engine.events(50).filter(event => event.seq > before) };
    }));
    console.log(`Proposal: ${input.proposal.side} ${input.proposal.symbol} ${dollars(input.proposal.notionalCents)} limit ${input.proposal.limitRate}`);
    for (const clamp of verdict.clamps) console.log(`  clamp gate ${clamp.gate} ${clamp.gateName}: ${clamp.limit}, ${dollars(clamp.beforeCents)} -> ${dollars(clamp.afterCents)}`);
    if (verdict.approved) console.log(`APPROVED cost ${dollars(verdict.costCents)}: ${JSON.stringify(verdict.order)} leverage ${config.leverage}`);
    else console.log(`BLOCKED at gate ${verdict.gate} ${verdict.gateName}: ${verdict.reason}`);
    console.log('Rows a live check would write (preview, not saved):');
    printEvents(rows.length, rows);
    break;
  }
  case 'try-close': {
    const input = readJson(rest[0]);
    const before = engine.events(1)[0]?.seq ?? 0;
    const { verdict, rows } = withJournal(journal => store.preview(() => ({
      verdict: engine.checkClose(input.position, input.market, journal ? positionId => journal.openedAt(positionId) : null),
      rows: engine.events(10).filter(event => event.seq > before) })));
    console.log(`Close: ${input.position?.symbol} position ${input.position?.positionId}`);
    console.log(verdict.approved ? 'APPROVED close' : `BLOCKED at gate ${verdict.gate}: ${verdict.reason}`);
    console.log('Rows a live check would write (preview, not saved):');
    printEvents(rows.length, rows);
    break;
  }
  case 'equity': {
    const account = readJson(rest[0]);
    const state = engine.markEquity(account);
    console.log(`Reading given: ${dollars(account.equityCents)} read at ${account.at}`);
    console.log(`Latest equity: ${dollars(state.lastCents!)} read at ${state.lastAt}, the equity the ${config.drawdownHalvePct}% halving is judged on`);
    console.log(`Drawdown: ${(state.drawdownBps / 100).toFixed(2)}% ${state.drawdownPeakCents === null ? 'with no earlier reading to measure it from' : `from ${dollars(state.drawdownPeakCents)}, the highest equity read before the latest since the restart`}`);
    console.log(`Loss rules: day ${state.day} start ${dollars(state.dayStartCents!)}, high-water mark ${dollars(state.peakCents!)}, ${pauseStatus(state.pausedDay)}, halted ${state.halted}`);
    if (state.closeAll.length > 0) console.log(`Close all: ${state.closeAll.map(item => `${item.symbol} position ${item.positionId}`).join(', ')}`);
    if (state.refreshPortfolio) console.log('Halted: this reading is not later than the latest one (older, read at the same time or already seen), so read the portfolio again for the positions to close');
    break;
  }
  case 'restart': {
    engine.restart(Number(rest[0]));
    console.log(`Restarted: halt cleared, peak set to ${dollars(Number(rest[0]))}`);
    break;
  }
  case 'spend': {
    const usd = (text: string | undefined) => Math.round(Number(text) * 1_000_000);
    if (rest[0] === 'reserve') {
      const result = spend.reservePlanningCall(usd(rest[1]), rest[2] ?? 'planning call');
      console.log(result.allowed ? `RESERVED as ${result.reservationId}: US$${(spend.spentToday() / 1e6).toFixed(4)} spent or reserved today` : `REFUSED: ${result.reason}`);
    } else if (rest[0] === 'settle') {
      const settled = spend.settle(Number(rest[1]), usd(rest[2]));
      console.log(`Settled reservation ${rest[1]} at US$${(usd(rest[2]) / 1e6).toFixed(4)}; US$${(settled.dayMicros / 1e6).toFixed(4)} spent or reserved today`);
      if (settled.overReservationMicros > 0) console.log(`OVER RESERVATION by US$${(settled.overReservationMicros / 1e6).toFixed(4)}${settled.overCap ? `; the day is past the US$${config.aiDailySpendCapUsd} cap and further calls are refused` : ''}`);
    } else if (rest[0] === 'record') {
      spend.record(usd(rest[1]), rest[2] ?? 'planning call');
      console.log(`Recorded US$${(usd(rest[1]) / 1e6).toFixed(4)}; US$${(spend.spentToday() / 1e6).toFixed(4)} spent or reserved today`);
    } else throw new Error('Use spend reserve <US$> [purpose], spend settle <reservation> <US$> or spend record <US$> <purpose>');
    break;
  }
  default:
    throw new Error('Commands: show, switch, flatten, try, try-close, equity, restart, spend');
}
store.close();
