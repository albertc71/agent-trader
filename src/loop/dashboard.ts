import type { SaxoDisclaimerReview } from '../broker/adapters/saxo/disclaimer-review.ts';
import { saxoDisclaimerPage } from './saxo-disclaimer-view.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { DashboardState } from './service.ts';
import type { Environment } from '../environment.ts';

export interface DashboardController {
  getState(): DashboardState;
  setKillSwitch(on: boolean, reason?: string): void;
  setFlatten(on: boolean, reason?: string): void;
  tick(): Promise<void>;
  // Keeps a refused dashboard write, such as a wrong off code, where the operator will see it.
  noteDashboardRefusal?(action: string, detail: string): void;
  // A person's answer to a Real buy's approval request; absent on a Demo engine.
  decideApproval?(id: number, token: string, approve: boolean, by?: string): { ok: true } | { ok: false; reason: string };
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agent-trader · Demo Dashboard</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #0f1419;
    --panel: #18202a;
    --line: #2a3544;
    --fg: #e7edf4;
    --muted: #93a4b8;
    --accent: #3b82f6;
    --ok: #22c55e;
    --warn: #f59e0b;
    --danger: #ef4444;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f4f6f9;
      --panel: #ffffff;
      --line: #dbe2ea;
      --fg: #111827;
      --muted: #526071;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.45;
    background: var(--bg);
    color: var(--fg);
    padding: 20px;
  }
  .wrap { max-width: 1280px; margin: 0 auto; display: grid; gap: 16px; }
  header {
    display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;
    background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 18px;
  }
  h1 { margin: 0; font-size: 18px; font-weight: 650; }
  h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
  .sub { color: var(--muted); font-size: 12px; }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  button {
    border: 1px solid var(--line); border-radius: 7px; padding: 7px 13px;
    font-size: 13px; font-weight: 600; cursor: pointer; background: var(--panel); color: var(--fg);
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
  button.ok { background: var(--ok); border-color: var(--ok); color: #0b1410; }
  .grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
  .card {
    background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px;
  }
  .metric-label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .metric-value { font-size: 22px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .metric-sub { color: var(--muted); font-size: 12px; margin-top: 4px; }
  .pill {
    display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    border: 1px solid var(--line);
  }
  .pill.ok { color: var(--ok); border-color: var(--ok); }
  .pill.warn { color: var(--warn); border-color: var(--warn); }
  .pill.danger { color: var(--danger); border-color: var(--danger); }
  .mono { font-family: var(--mono); font-size: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  .empty { color: var(--muted); font-style: italic; padding: 6px 0; }
  .two-col { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); }
  .pos { color: var(--ok); }
  .neg { color: var(--danger); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>agent-trader <span class="pill" id="service-pill">starting</span></h1>
      <div class="sub" id="status-line">Waiting for first tick...</div>
      <div class="sub" id="halt-line"></div>
    </div>
    <div class="controls">
      <span class="pill" id="kill-pill">Kill switch: --</span>
      <button id="kill-btn" type="button">Toggle Kill Switch</button>
      <span class="pill" id="flatten-pill">Flatten: --</span>
      <button id="flatten-btn" type="button">Toggle Flatten</button>
      <button id="tick-btn" class="primary" type="button">Run Tick</button>
    </div>
  </header>

  <section class="grid">
    <div class="card">
      <div class="metric-label">Demo Equity</div>
      <div class="metric-value" id="equity-val">--</div>
      <div class="metric-sub" id="cash-val">Cash: --</div>
    </div>
    <div class="card">
      <div class="metric-label">Day P&amp;L vs Demo Balance</div>
      <div class="metric-value" id="pnl-val">--</div>
      <div class="metric-sub" id="peak-val">Peak: --</div>
    </div>
    <div class="card">
      <div class="metric-label">AI Spend Today</div>
      <div class="metric-value" id="spend-val">--</div>
      <div class="metric-sub" id="esc-val">Jev escalations: --</div>
    </div>
    <div class="card">
      <div class="metric-label">Open Positions</div>
      <div class="metric-value" id="pos-count">--</div>
      <div class="metric-sub" id="unresolved-count">Unresolved orders: --</div>
    </div>
  </section>

  <section class="card" id="real-section" hidden>
    <h2>Real orders waiting for your approval</h2>
    <p class="sub" id="real-line"></p>
    <div id="approvals-container"></div>
    <h3 id="costs-title">Quoted costs</h3>
    <div id="costs-container"></div>
  </section>

  <section class="card">
    <h2>Today's Plan (<span id="plan-day">--</span>)</h2>
    <div class="two-col" id="plans-container"></div>
  </section>

  <section class="two-col">
    <div class="card">
      <h2>Open Positions</h2>
      <div id="positions-container"></div>
    </div>
    <div class="card">
      <h2>Order Journal (Unresolved &amp; Recent)</h2>
      <div id="intents-container"></div>
    </div>
  </section>

  <section class="card">
    <h2>Fills, Slippage &amp; Realized P&amp;L</h2>
    <div id="fills-container"></div>
  </section>

  <section class="two-col">
    <div class="card">
      <h2>Proposed &amp; Clamped Orders (Risk Gates)</h2>
      <div id="risk-events-container"></div>
    </div>
    <div class="card">
      <h2>Events with Jev Answers</h2>
      <div id="jev-container"></div>
    </div>
  </section>

  <section class="card">
    <h2>Loop Activity &amp; Risk Limits</h2>
    <div class="two-col">
      <div id="loop-events-container"></div>
      <div id="limits-container"></div>
    </div>
  </section>
</div>
<script>
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const usd = (cents) => cents == null ? '--' : 'US$' + (cents / 100).toFixed(2);
const microsUsd = (m) => 'US$' + ((m || 0) / 1e6).toFixed(4);
const shortTime = (iso) => iso ? iso.replace('T', ' ').slice(0, 19) + 'Z' : '--';

function renderPlan(label, plan) {
  if (!plan) return '<div><h3>' + esc(label) + '</h3><p class="empty">No plan generated for today yet.</p></div>';
  const rows = Object.values(plan.stocks || {}).map(s =>
    '<tr><td class="mono">' + esc(s.symbol) + '</td><td>' + esc(s.rating) + '</td><td>' +
    s.conviction.toFixed(2) + '</td><td class="mono">' + esc(s.entryCondition) + '</td><td>' +
    esc(s.thesis) + '</td></tr>'
  ).join('');
  return '<div><h3>' + esc(label) + ' <span class="pill">' + esc(plan.mode) + ' / ' + esc(plan.trigger) + '</span></h3>' +
    '<p class="sub">' + esc(plan.marketView) + '</p>' +
    '<table><thead><tr><th>Symbol</th><th>Rating</th><th>Conv</th><th>Condition</th><th>Thesis</th></tr></thead><tbody>' +
    rows + '</tbody></table></div>';
}

function render(state) {
  const s = state.status;
  const pill = document.getElementById('service-pill');
  pill.textContent = s.running ? 'running' : 'stopped';
  pill.className = 'pill ' + (s.running ? 'ok' : 'warn');
  document.getElementById('status-line').textContent =
    (s.liveBuySource === 'signed-strategy' ? 'Buy source: signed strategies' : s.liveBuySource === 'approved-plan' ? 'Buy source: approved session plan' : 'Planner: ' + s.plannerMode + ' | Jev: ' + (s.jevConfigured ? 'configured' : 'unconfigured')) +
    ' | Last tick: ' + shortTime(s.lastTickAt) + ' | Last reconcile: ' + shortTime(s.lastReconcileAt) +
    (s.lastError ? ' | Error: ' + s.lastError : '');

  const ks = state.killSwitch;
  const kp = document.getElementById('kill-pill');
  kp.textContent = 'Kill switch: ' + (ks.on ? 'ON' : 'OFF');
  kp.className = 'pill ' + (ks.on ? 'danger' : 'ok');
  const kb = document.getElementById('kill-btn');
  kb.textContent = ks.on ? 'Turn Kill Switch OFF' : 'Engage Kill Switch';
  kb.className = ks.on ? 'ok' : 'danger';
  kb.dataset.nextOn = ks.on ? 'false' : 'true';

  const fl = state.flatten;
  const flatOn = fl.on || !fl.readable;
  const fp = document.getElementById('flatten-pill');
  fp.textContent = 'Flatten: ' + (!fl.readable ? 'UNREADABLE' : fl.on ? 'ON' : 'OFF');
  fp.className = 'pill ' + (flatOn ? 'warn' : 'ok');
  const fb = document.getElementById('flatten-btn');
  fb.textContent = fl.on ? 'Turn Flatten OFF' : 'Flatten Everything';
  fb.className = fl.on ? 'ok' : 'danger';
  fb.dataset.nextOn = fl.on ? 'false' : 'true';
  const haltLines = [];
  if (ks.on) haltLines.push('Kill switch: ' + ks.reasons.join('; '));
  // A Real engine shows only what flatten asks for: its cancels and closes may be held, waiting for
  // approval or for a session, so the line never says they happened.
  if (fl.on) haltLines.push('Flatten set by ' + fl.by + ' at ' + fl.at + ': buys blocked, ' + (saxoDashboard
    ? flatScope + '; ' + (configuredSaxo ? 'broker order writes are held' : 'check the journal for confirmed outcomes')
    : state.real
    ? 'cancels of this engine\\'s resting orders and closes of the positions it opened requested' + (!state.real.ordersArmed ? '; orders are not armed, so none is sent'
      : state.real.approvalsLeft > 0 ? '; each close waits for your approval below and for its market\\'s regular session' : '; each close waits for its market\\'s regular session')
    : 'resting orders cancelled, positions closed'));
  if (!fl.readable) haltLines.push('Flatten state cannot be read: buys blocked');
  if (state.aiPausedFor && s.liveBuySource !== 'signed-strategy') haltLines.push((s.liveBuySource === 'approved-plan' ? 'Session planner paused: ' : 'Planner and Jev paused: ') + state.aiPausedFor);
  document.getElementById('halt-line').textContent = haltLines.join(' | ');

  const a = state.account;
  document.getElementById('equity-val').textContent = usd(a.equityCents);
  document.getElementById('cash-val').textContent = 'Cash: ' + usd(a.cashCents) + ' | Start: ' + usd(a.dayStartCents);
  const pnlEl = document.getElementById('pnl-val');
  pnlEl.textContent = a.pnlCents == null ? '--' : (a.pnlCents >= 0 ? '+' : '') + usd(a.pnlCents);
  pnlEl.className = 'metric-value ' + (a.pnlCents == null ? '' : a.pnlCents >= 0 ? 'pos' : 'neg');
  document.getElementById('peak-val').textContent = 'Peak: ' + usd(a.peakCents) + (a.drawdownHalted ? ' (HALTED)' : a.dayPaused ? ' (PAUSED)' : '');

  document.getElementById('spend-val').textContent = microsUsd(state.spend.dayMicros) + ' / US$' + state.spend.capUsd.toFixed(2);
  document.getElementById('esc-val').textContent = 'Jev escalations: ' + state.jev.escalationsToday + ' / ' + state.jev.maxEscalationsPerDay;

  document.getElementById('pos-count').textContent = String(a.positions.length) + ' / ' + state.limits.maxPositions;
  document.getElementById('unresolved-count').textContent = 'Unresolved orders: ' + state.orders.unresolved.length;

  document.getElementById('plan-day').textContent = state.plans.today;
  document.getElementById('plans-container').innerHTML =
    renderPlan('UK Session (' + state.plans.times.uk + ')', state.plans.uk) +
    renderPlan('US Session (' + state.plans.times.us + ')', state.plans.us);

  document.getElementById('positions-container').innerHTML = a.positions.length === 0
    ? '<p class="empty">No open positions on Demo.</p>'
    : '<table><thead><tr><th>ID</th><th>Symbol</th><th>Units</th><th>Open</th><th>Price</th><th>Value</th></tr></thead><tbody>' +
      a.positions.map(p => '<tr><td class="mono">' + p.positionId + '</td><td class="mono">' + esc(p.symbol) + '</td><td>' +
        (p.units ?? '--') + '</td><td>' + (p.openRate ?? '--') + '</td><td>' + (p.currentPrice ?? '--') + '</td><td>' + usd(p.valueCents) + '</td></tr>').join('') +
      '</tbody></table>';

  const intents = state.orders.recentIntents;
  document.getElementById('intents-container').innerHTML = intents.length === 0
    ? '<p class="empty">No order intents recorded yet.</p>'
    : '<table><thead><tr><th>Kind</th><th>Subject</th><th>State</th><th>Order ID</th><th>Detail</th></tr></thead><tbody>' +
      intents.slice(0, 15).map(i => '<tr><td>' + esc(i.kind) + '</td><td class="mono">' + esc(i.subject) + '</td><td><span class="pill">' +
        esc(i.state) + '</span></td><td class="mono">' + (i.orderId ?? '--') + '</td><td>' + esc(i.detail ?? '') + '</td></tr>').join('') +
      '</tbody></table>';

  const fills = state.orders.fills;
  document.getElementById('fills-container').innerHTML = fills.length === 0
    ? '<p class="empty">No fills recorded yet.</p>'
    : '<table><thead><tr><th>Time</th><th>Kind</th><th>Symbol</th><th>Units</th><th>Price</th><th>Slippage</th><th>P&amp;L</th><th>Why</th><th>Plan</th><th>Code / config</th></tr></thead><tbody>' +
      fills.slice(0, 15).map(f => '<tr><td class="mono">' + shortTime(f.executedAt) + '</td><td>' + esc(f.kind) + '</td><td class="mono">' +
        esc(f.symbol ?? '--') + '</td><td>' + f.units + '</td><td>' + f.price + '</td><td>' + (f.slippageBps == null ? '--' : f.slippageBps.toFixed(2) + ' bps') +
        '</td><td class="' + (f.realizedPnlCents == null ? '' : f.realizedPnlCents >= 0 ? 'pos' : 'neg') + '">' + (f.realizedPnlCents == null ? '--' : usd(f.realizedPnlCents)) +
        '</td><td>' + esc(f.kind === 'open' ? (f.strategyId && f.strategyId.indexOf('#') >= 0 ? 'signal ' + f.strategyId.split('#')[0] : (f.entryCondition ?? '--')) + (f.conviction == null ? '' : ' · conv ' + f.conviction.toFixed(2)) : (f.exitReason ?? '--')) +
        '</td><td class="mono">' + esc((f.strategyId ?? '--').replace(/#([0-9a-f]{12})[0-9a-f]+$/, '#$1')) + (f.planSeq == null ? '' : ' #' + f.planSeq) +
        '</td><td class="mono">' + esc((f.gitHead ?? '--').slice(0, 8) + ' / ' + (f.riskConfigSha256 ?? '--').slice(0, 8)) + '</td></tr>').join('') +
      '</tbody></table>';

  const revents = state.orders.riskEvents;
  document.getElementById('risk-events-container').innerHTML = revents.length === 0
    ? '<p class="empty">No proposed, clamped, or blocked orders yet.</p>'
    : '<table><thead><tr><th>Time</th><th>Kind</th><th>Symbol</th><th>Gate</th><th>Before</th><th>After</th><th>Limit</th></tr></thead><tbody>' +
      revents.slice(0, 20).map(e => '<tr><td class="mono">' + shortTime(e.at) + '</td><td>' + esc(e.kind) + '</td><td class="mono">' +
        esc(e.symbol) + '</td><td>' + esc(e.gateName) + '</td><td>' + usd(e.beforeCents) + '</td><td>' + usd(e.afterCents) + '</td><td>' + esc(e.limit) + '</td></tr>').join('') +
      '</tbody></table>';

  const jevNews = state.jev.newsScreens;
  const jevCharts = state.jev.chartScreens;
  document.getElementById('jev-container').innerHTML = (jevNews.length === 0 && jevCharts.length === 0)
    ? '<p class="empty">No Jev news or chart screens recorded yet.</p>'
    : (jevNews.length > 0 ? '<h3>News Screens</h3><table><thead><tr><th>Symbol</th><th>Dir</th><th>Mat</th><th>Contra</th><th>Esc</th><th>Headline</th></tr></thead><tbody>' +
      jevNews.slice(0, 10).map(n => '<tr><td class="mono">' + esc(n.symbol) + '</td><td>' + esc(n.direction) + '</td><td>' +
        n.material.toFixed(2) + '</td><td>' + n.contradicts.toFixed(2) + '</td><td>' + n.escalate.toFixed(2) + '</td><td>' + esc(n.headline) + '</td></tr>').join('') +
      '</tbody></table>' : '') +
      (jevCharts.length > 0 ? '<h3>Chart Screens</h3><table><thead><tr><th>Time</th><th>Symbol</th><th>Entry Match</th><th>Invalidated</th></tr></thead><tbody>' +
      jevCharts.slice(0, 10).map(c => '<tr><td class="mono">' + shortTime(c.screenedAt) + '</td><td class="mono">' + esc(c.symbol) + '</td><td>' +
        c.entryMatch.toFixed(2) + '</td><td>' + c.invalidated.toFixed(2) + '</td></tr>').join('') +
      '</tbody></table>' : '');

  document.getElementById('loop-events-container').innerHTML = state.loopEvents.length === 0
    ? '<p class="empty">No loop activity yet.</p>'
    : '<h3>Loop Events</h3><table><thead><tr><th>Time</th><th>Kind</th><th>Symbol</th><th>Summary</th></tr></thead><tbody>' +
      state.loopEvents.slice(0, 15).map(ev => '<tr><td class="mono">' + shortTime(ev.at) + '</td><td>' + esc(ev.kind) + '</td><td class="mono">' +
        esc(ev.symbol ?? '--') + '</td><td>' + esc(ev.summary) + '</td></tr>').join('') +
      '</tbody></table>';

  renderReal(state.real);

  const lim = state.limits;
  document.getElementById('limits-container').innerHTML =
    '<h3>Risk Config</h3><table><tbody>' +
    '<tr><td>Per-stock / Gross / Max positions</td><td class="mono">' + lim.perStockPct + '% / ' + lim.grossPct + '% / ' + lim.maxPositions + '</td></tr>' +
    '<tr><td>Day pause / Halve / Halt</td><td class="mono">' + (state.real ? usd(state.real.limits.dayLossPauseCents) : lim.dayLossPausePct + '%') + ' / ' + lim.drawdownHalvePct + '% / ' + lim.drawdownHaltPct + '%</td></tr>' +
    '<tr><td>Stop / Target / Leverage</td><td class="mono">' + (s.liveBuySource === 'signed-strategy' ? 'Signed ATR rules' : lim.stopLossPct + '% / ' + lim.takeProfitPct + '%') + ' / ' + lim.leverage + 'x</td></tr>' +
    '<tr><td>Max orders / day &amp; AI cap</td><td class="mono">' + lim.maxOrdersPerDay + ' / US$' + lim.aiDailySpendCapUsd + '</td></tr>' +
    '</tbody></table>' +
    '<h3>Decision Schedule</h3><p id="schedule-reading">' + esc(state.schedule.reading) + '</p>' +
    state.schedule.warnings.map(w => '<p class="empty">' + esc(w) + '</p>').join('') +
    (state.schedule.nextRuns.length === 0 ? '' : '<table><thead><tr><th>Next run (London)</th><th>Markets</th></tr></thead><tbody>' +
      state.schedule.nextRuns.map(run => '<tr><td class="mono">' + esc(new Date(run.at).toLocaleString('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) +
        '</td><td>' + esc(run.markets.map(m => m === 'UK' ? 'London' : 'US').join(' and ')) + '</td></tr>').join('') + '</tbody></table>');
}

let realEngine = false;

function approvalBuyLabel(decision) {
  const source = (decision || '').split(' via ')[1];
  if (!source) return 'Buy on the plan alone';
  if (/^plan:[0-9a-f]{64}$/.test(source)) return 'Buy on approved plan <span class="mono">' + esc(source.slice(5, 17)) + '</span>';
  return 'Buy on signal <span class="mono">' + esc(source.replace(/#([0-9a-f]{12})[0-9a-f]*$/, '#$1')) + '</span>';
}

function renderReal(real) {
  const section = document.getElementById('real-section');
  realEngine = !!real;
  section.hidden = !real;
  if (!real) return;
  const lim = real.limits;
  const venueName = real.venueName || (real.venue === 'saxo' ? 'Saxo' : 'eToro');
  const modeLabel = real.accountMode === 'isa' ? ' (ISA cash-only)' : real.accountMode === 'general' ? ' (General cash-only)' : '';
  document.getElementById('costs-title').textContent = venueName + "'s quoted costs";
  document.getElementById('real-line').textContent = (real.ordersArmed ? '' : 'Orders are held: this engine was started without --arm-real-orders and sends nothing. ') +
    'You approve each of the first ' + lim.approvalsRequired + ' real orders, buys and closes' + modeLabel + '; ' + real.approvalsLeft +
    ' left. A request expires after ' + lim.approvalExpiryMinutes + ' minutes. Caps: ' + usd(lim.maxOrderCents) + ' an order, ' + usd(lim.maxOpenCents) +
    ' open, ' + usd(lim.dayLossPauseCents) + ' day loss pauses buys. ' + venueName + ' rejections in a row: ' + real.rejectionStreak + ' of ' + lim.rejectionsToHalt + '.';
  document.getElementById('approvals-container').innerHTML = real.approvals.length === 0
    ? '<p class="empty">No order is waiting for approval.</p>'
    : '<table><thead><tr><th>Order</th><th>Symbol</th><th>Value</th><th>Units</th><th>Limit</th><th>Expires</th><th></th></tr></thead><tbody>' +
      real.approvals.map(a => '<tr><td>' + (a.kind === 'close' ? 'Close position ' + a.positionId : approvalBuyLabel(a.decision)) + '</td><td class="mono">' + esc(a.symbol) + '</td><td>' + usd(a.costCents) + '</td><td>' + (a.units ?? '--') + '</td><td>' + (a.limitRate ?? '--') +
        '</td><td class="mono">' + shortTime(a.expiresAt) + '</td><td>' + (a.state === 'approved' ? '<span class="pill ok">approved, sending after a fresh check</span>'
        : a.token ? '<button class="ok" data-approve="' + a.id + '" data-token="' + esc(a.token) + '">Approve</button> <button data-decline="' + a.id + '" data-token="' + esc(a.token) + '">Decline</button>'
        : '<span class="pill warn">asked before a restart; waits to expire</span>') + '</td></tr>').join('') + '</tbody></table>';
  document.getElementById('costs-container').innerHTML = real.costQuotes.length === 0
    ? '<p class="empty">No costs asked yet.</p>'
    : '<table><thead><tr><th>Time</th><th>Symbol</th><th>Buy</th><th>Spread</th><th>All costs</th><th>Verdict</th></tr></thead><tbody>' +
      real.costQuotes.slice(0, 10).map(c => '<tr><td class="mono">' + shortTime(c.at) + '</td><td class="mono">' + esc(c.symbol) + '</td><td>' + usd(c.costCents) + '</td><td>' +
        (c.spreadBps == null ? '--' : (c.spreadBps / 100).toFixed(2) + '%') + '</td><td>' + (c.totalBps == null ? '--' : (c.totalBps / 100).toFixed(2) + '%') + '</td><td>' + esc(c.verdict) + '</td></tr>').join('') +
      '</tbody></table>';
}

async function answerApproval(id, token, approve) {
  if (approve && !window.confirm('Send this real-money order once it passes every check again?')) return;
  const res = await fetch('/api/approvals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF_TOKEN },
    body: JSON.stringify({ id: Number(id), token, approve }),
  });
  if (!res.ok) window.alert((await res.json()).error);
  await refresh();
}

document.getElementById('approvals-container').addEventListener('click', (e) => {
  const target = e.target;
  if (target.dataset.approve) answerApproval(target.dataset.approve, target.dataset.token, true);
  else if (target.dataset.decline) answerApproval(target.dataset.decline, target.dataset.token, false);
});

async function refresh() {
  const res = await fetch('/api/state');
  if (res.ok) render(await res.json());
}

async function toggle(path, on) {
  const body = { on, reason: 'dashboard' };
  if (!on) {
    const offCode = window.prompt('Enter the off code printed in the console when agent-trader started');
    if (offCode === null) return;
    body.offCode = offCode.trim();
  }
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF_TOKEN },
    body: JSON.stringify(body),
  });
  if (!res.ok) window.alert((await res.json()).error);
  await refresh();
}

document.getElementById('kill-btn').addEventListener('click', (e) => toggle('/api/kill-switch', e.currentTarget.dataset.nextOn === 'true'));
document.getElementById('flatten-btn').addEventListener('click', (e) => {
  const on = e.currentTarget.dataset.nextOn === 'true';
  if (on && !window.confirm(saxoDashboard
    ? flatScope + '. ' + (configuredSaxo ? 'Broker order writes are held.' : 'Check the journal for confirmed outcomes.') + ' Continue?'
    : realEngine
    ? 'Flatten cancels this engine\\'s resting orders and closes the positions it opened; positions you opened yourself stay. While its first orders need approval, each close waits for yours. Continue?'
    : 'Flatten cancels the app\\'s resting orders and closes every open position on the Demo account. Continue?')) return;
  toggle('/api/flatten', on);
});

document.getElementById('tick-btn').addEventListener('click', async () => {
  await fetch('/api/tick', { method: 'POST', headers: { 'x-csrf-token': CSRF_TOKEN } });
  await refresh();
});

refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 64 * 1024) throw new Error('Request body too large');
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

// The CSRF token is in the page, so any script that can read the page can send it. Turning the kill
// switch or flatten off also needs the off code, which only the console that started the app shows;
// turning either on needs no code, so stopping trading is never harder than resuming it.
//
// Approving a Real buy also needs the request's own single-use token, which only the page that shows
// the request holds, and an Origin header naming this dashboard: a request with no Origin, which
// the other writes accept from tools such as curl, is refused for an approval.
export function createDashboardServer(controller: DashboardController, options: { offCode?: string; environment?: Environment; standIn?: string; broker?: 'etoro' | 'saxo'; saxoDisclaimers?: SaxoDisclaimerReview;
  saxoDesktop?: { engine: 'sim' | 'live'; recorded: boolean; mayPoll(): boolean } } = {}) {
  const csrfToken = randomBytes(24).toString('hex');
  const offCode = options.offCode ?? randomBytes(5).toString('hex');
  const digest = (text: string) => createHash('sha256').update(text).digest();
  const offCodeDigest = digest(offCode);
  const offCodeMatches = (given: unknown) => typeof given === 'string' && timingSafeEqual(digest(given), offCodeDigest);
  const titled = options.environment === 'real' ? DASHBOARD_HTML.replaceAll('Demo', 'Real') : DASHBOARD_HTML;
  const page = options.standIn === undefined ? titled : titled
    .replace('<body>', `<body>\n<p id="stand-in" role="note" style="padding:8px;border:1px solid">${options.standIn}: a scripted stand-in. No order leaves this computer and no real money moves.</p>`)
    .replace('Send this real-money order once it passes every check again?', `Send this order to the ${options.standIn} once it passes every check again? No real money moves.`);
  const finalHtml = options.broker === 'saxo'
    ? page.replace('Quoted costs', "Saxo's quoted costs")
      .replace('<body>', options.saxoDisclaimers ? '<body><p><a href="/disclaimers">Review Saxo disclaimers</a></p>' : '<body>')
    : page.replace('Quoted costs', "eToro's quoted costs");
  const desktopHtml = options.saxoDesktop ? finalHtml.replace(
    "const offCode = window.prompt('Enter the off code printed in the console when agent-trader started');",
    "const offCode = null; window.alert('Use typed Resume on the owning Saxo desktop card.');",
  ) : finalHtml;
  const htmlWithToken = desktopHtml.replace('<script>', `<script>\nconst CSRF_TOKEN = ${JSON.stringify(csrfToken)};
const saxoDashboard = ${options.broker === 'saxo'};
const configuredSaxo = ${Boolean(options.saxoDesktop && !options.saxoDesktop.recorded)};
const flatScope = ${JSON.stringify(options.environment === 'real'
    ? 'Requests cancellation of this engine’s resting orders and closure of positions it opened'
    : 'Requests cancellation of the app’s resting orders and closure of every position on the Sim account')};`);
  let boundPort: number | null = null;

  function isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    if (boundPort !== null && hostHeader === `127.0.0.1:${boundPort}`) return true;
    return hostHeader === '127.0.0.1';
  }

  function isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return true;
    if (boundPort !== null && originHeader === `http://127.0.0.1:${boundPort}`) return true;
    return originHeader === 'http://127.0.0.1';
  }

  const server: Server = createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }
    const url = req.url?.split('?')[0] ?? '/';
    try {
      if (req.method === 'GET' && url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(htmlWithToken);
        return;
      }
      if (options.saxoDisclaimers && req.method === 'GET' && url === '/disclaimers') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${csrfToken}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
        res.end(saxoDisclaimerPage(csrfToken, options.saxoDesktop?.engine ?? (options.environment === 'real' ? 'live' : 'sim'), options.saxoDesktop?.recorded ?? false));
        return;
      }
      if (options.saxoDisclaimers && req.method === 'GET' && url === '/api/saxo-disclaimers') {
        sendJson(res, 200, options.saxoDisclaimers.list());
        return;
      }
      if (req.method === 'GET' && url === '/api/state') {
        sendJson(res, 200, controller.getState());
        return;
      }
      if (req.method === 'POST') {
        const token = req.headers['x-csrf-token'];
        if (token !== csrfToken || !isAllowedOrigin(req.headers.origin)) {
          sendJson(res, 403, { error: 'Invalid CSRF token or origin' });
          return;
        }
      }
      if (options.saxoDisclaimers && req.method === 'POST' && url === '/api/saxo-disclaimers') {
        if (boundPort === null || req.headers.origin !== `http://127.0.0.1:${boundPort}`) {
          sendJson(res, 403, { error: 'Review the disclaimer on this dashboard page' });
          return;
        }
        const body = await readJsonBody(req);
        try {
          if (body.action === 'accept') await options.saxoDisclaimers.accept(body);
          else if (body.action === 'dismiss') options.saxoDisclaimers.dismiss(body.id);
          else { sendJson(res, 400, { error: 'Choose accept or dismiss' }); return; }
        } catch (error) {
          sendJson(res, 409, { error: error instanceof Error ? error.message : 'Saxo disclaimer response refused' });
          return;
        }
        sendJson(res, 200, options.saxoDisclaimers.list());
        return;
      }
      if (req.method === 'POST' && (url === '/api/kill-switch' || url === '/api/flatten')) {
        const body = await readJsonBody(req);
        if (typeof body.on !== 'boolean') {
          sendJson(res, 400, { error: 'Expected boolean "on"' });
          return;
        }
        const name = url === '/api/flatten' ? 'flatten' : 'kill switch';
        if (options.saxoDesktop && !body.on) {
          sendJson(res, 403, { error: 'Use typed Resume on the owning Saxo desktop card.' });
          return;
        }
        if (options.saxoDesktop && url === '/api/flatten' && !options.saxoDesktop.mayPoll()) {
          sendJson(res, 409, { error: 'Confirm Saxo sign-in and feed permission on the owning desktop card.' });
          return;
        }
        if (!body.on && !offCodeMatches(body.offCode)) {
          controller.noteDashboardRefusal?.(`${name.replace(' ', '-')}-off`, body.offCode === undefined ? 'no off code given' : 'wrong off code');
          sendJson(res, 403, { error: `Turning ${name} off needs the off code printed in the console when agent-trader started` });
          return;
        }
        const reason = typeof body.reason === 'string' ? body.reason : 'dashboard';
        if (url === '/api/flatten') controller.setFlatten(body.on, reason);
        else controller.setKillSwitch(body.on, reason);
        sendJson(res, 200, controller.getState());
        return;
      }
      if (req.method === 'POST' && url === '/api/approvals') {
        if (options.saxoDesktop && !options.saxoDesktop.mayPoll()) {
          sendJson(res, 409, { error: 'Confirm Saxo sign-in and feed permission on the owning desktop card.' });
          return;
        }
        // Only this dashboard's own page, on its own port, answers approvals: no other origin, and no
        // request without one, even where the other routes let a bare 127.0.0.1 through.
        if (boundPort === null || req.headers.origin !== `http://127.0.0.1:${boundPort}`) {
          sendJson(res, 403, { error: 'Approving an order needs this dashboard page' });
          return;
        }
        if (!controller.decideApproval) {
          sendJson(res, 404, { error: 'This engine takes no approvals' });
          return;
        }
        const body = await readJsonBody(req);
        if (!Number.isSafeInteger(body.id) || typeof body.token !== 'string' || typeof body.approve !== 'boolean') {
          sendJson(res, 400, { error: 'Expected id, token and approve' });
          return;
        }
        const result = controller.decideApproval(body.id as number, body.token, body.approve, 'dashboard');
        if (!result.ok) {
          sendJson(res, 409, { error: result.reason });
          return;
        }
        sendJson(res, 200, controller.getState());
        return;
      }
      if (req.method === 'POST' && url === '/api/tick') {
        if (options.saxoDesktop && !options.saxoDesktop.mayPoll()) {
          sendJson(res, 409, { error: 'Confirm Saxo sign-in and feed permission on the owning desktop card.' });
          return;
        }
        await controller.tick();
        sendJson(res, 200, controller.getState());
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal error' });
    }
  });

  async function listen(port = 3000): Promise<{ host: '127.0.0.1'; port: number; url: string }> {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    boundPort = actualPort;
    return { host: '127.0.0.1', port: actualPort, url: `http://127.0.0.1:${actualPort}` };
  }

  async function close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
    });
  }

  return { server, csrfToken, offCode, listen, close };
}
