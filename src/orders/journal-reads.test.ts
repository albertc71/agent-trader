// Intent: the approved speed plan for the 2-second poll - the faster list reads return exactly
// the rows the earlier reads returned, in the same order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openRiskStore } from '../risk/store.ts';
import { random } from '../risk/test-inputs.ts';
import { openJournal, UNRESOLVED } from './journal.ts';
import type { FillRow, Intent, IntentKind, IntentState, Journal } from './journal.ts';

const placeholders = UNRESOLVED.map(() => '?').join(',');
const dropJournalIndexes = `DROP INDEX intents_recent;
  DROP INDEX intents_state;
  DROP INDEX intents_open_position;
  DROP INDEX fills_executed;
  DROP INDEX venue_closes_closed;`;

function toIntent(row: Record<string, any>): Intent {
  return { id: row.id, kind: row.kind, subject: row.subject, payload: JSON.parse(row.payload), state: row.state,
    orderId: row.order_id ?? null, positionId: row.position_id ?? null, detail: row.detail ?? null, lookups: row.lookups,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

function earlierReads(db: DatabaseSync) {
  function fills(limit = 50): FillRow[] {
    const rows = db.prepare(`SELECT * FROM (
        SELECT f.intent_id, f.kind, f.order_id, f.position_id, f.instrument, f.price, f.units, f.conversion_rate, f.fees_usd, f.executed_at,
          f.slippage_bps, f.realized_pnl_cents, a.strategy_id, a.plan_seq, a.entry_condition, a.conviction, a.exit_reason, a.git_head,
          a.risk_config_sha256, a.planner_config_sha256,
          COALESCE(json_extract(i.payload, '$.symbol'), (SELECT json_extract(oi.payload, '$.symbol') FROM intents oi
            WHERE oi.kind = 'open' AND oi.position_id = f.position_id LIMIT 1)) AS symbol
        FROM fills f JOIN intents i ON i.id = f.intent_id LEFT JOIN attributions a ON a.intent_id = f.intent_id
        UNION ALL
        SELECT NULL, 'close', NULL, v.position_id, v.instrument, v.close_rate, v.units, NULL, v.fees_usd, v.closed_at,
          NULL, v.realized_pnl_cents, a.strategy_id, a.plan_seq, NULL, NULL, 'venue-' || v.exit, a.git_head,
          a.risk_config_sha256, a.planner_config_sha256, json_extract(o.payload, '$.symbol')
        FROM venue_closes v JOIN intents o ON o.id = v.open_intent_id LEFT JOIN attributions a ON a.intent_id = v.open_intent_id)
      ORDER BY executed_at DESC, COALESCE(intent_id, 'venue:' || position_id) DESC LIMIT ?`).all(limit) as Record<string, any>[];
    return rows.map(row => ({ intentId: row.intent_id ?? null, kind: row.kind, symbol: row.symbol ?? null, orderId: row.order_id ?? null, positionId: row.position_id,
      instrument: row.instrument, price: row.price, units: row.units, conversionRate: row.conversion_rate ?? null, feesUsd: row.fees_usd,
      executedAt: row.executed_at, slippageBps: row.slippage_bps ?? null, realizedPnlCents: row.realized_pnl_cents ?? null,
      strategyId: row.strategy_id ?? null, planSeq: row.plan_seq ?? null, entryCondition: row.entry_condition ?? null, conviction: row.conviction ?? null,
      exitReason: row.exit_reason ?? null, gitHead: row.git_head ?? null, riskConfigSha256: row.risk_config_sha256 ?? null,
      plannerConfigSha256: row.planner_config_sha256 ?? null }));
  }

  function recent(limit = 50): Intent[] {
    return (db.prepare('SELECT * FROM intents ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?').all(limit) as Record<string, any>[]).map(toIntent);
  }

  function unresolved(): Intent[] {
    return (db.prepare(`SELECT * FROM intents WHERE state IN (${placeholders}) ORDER BY rowid`).all(...UNRESOLVED) as Record<string, any>[]).map(toIntent);
  }

  const spentOn = (day: string) => (db.prepare('SELECT COALESCE(SUM(micros), 0) AS n FROM ai_spend WHERE day = ?').get(day) as { n: number }).n;
  return { fills, recent, unresolved, spentOn };
}

const days = ['2026-12-02', '2026-12-03', '2026-12-04'];
const times = days.map(day => `${day}T15:00:00.000Z`);
const positions = [9, 10, 2, 101, 85, 7, 3002, 42, 16, 3, 111, 4, 98, 21, 104];
const states: IntentState[] = ['saved', 'refused', 'accepted', 'unknown', 'pending', 'partial', 'filled', 'partial-terminal',
  'filled-closed', 'rejected', 'cancelled', 'closed', 'terminal-partial', 'done', 'operator-resolved'];

function generate(db: DatabaseSync, seed: number) {
  const rand = random(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)];
  const time = () => pick(times);
  const intent = db.prepare(`INSERT INTO intents (id, kind, subject, payload, state, order_id, position_id, lookups, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const event = db.prepare('INSERT INTO intent_events (intent_id, at, state) VALUES (?, ?, ?)');
  const attribution = db.prepare(`INSERT INTO attributions (intent_id, strategy_id, plan_seq, entry_condition, conviction, exit_reason,
    git_head, risk_config_sha256, planner_config_sha256, recorded_at) VALUES (?, ?, ?, ?, ?, ?, 'abc', 'r', 'p', ?)`);
  const fill = db.prepare(`INSERT INTO fills (intent_id, kind, order_id, position_id, instrument, price, units, conversion_rate,
    fees_usd, executed_at, slippage_bps, realized_pnl_cents, recorded_at) VALUES (?, ?, ?, ?, ?, 105, ?, 1, 0.1, ?, ?, ?, ?)`);
  const venue = db.prepare(`INSERT INTO venue_closes (position_id, open_intent_id, instrument, units, close_rate, closed_at, exit,
    net_profit_usd, fees_usd, realized_pnl_cents, recorded_at) VALUES (?, ?, ?, 2, 99, ?, ?, -2, 0, -200, ?)`);
  const spend = db.prepare('INSERT INTO ai_spend (at, day, micros, purpose, state) VALUES (?, ?, ?, ?, ?)');

  let intents = 0;
  let fills = 0;
  function save(kind: IntentKind, state: IntentState, subject: string, payload: Record<string, string | number>, positionId: number | null = null) {
    const id = `${Math.floor(rand() * 65536).toString(16)}-${++intents}`;
    const orderId = kind === 'edit' || kind === 'cancel' || ['saved', 'refused', 'unknown'].includes(state) ? null : 1000 + intents;
    intent.run(id, kind, subject, JSON.stringify(payload), state, orderId, positionId, pick([0, 1, 2]), time(), time());
    event.run(id, time(), state);
    const buy = kind === 'open';
    if ((buy || kind === 'close') && rand() < 0.5) {
      attribution.run(id, buy ? 'breakout' : null, buy ? intents : null, buy ? 'entry' : null, buy ? 0.8 : null, buy ? null : 'flatten', time());
    }
    if (positionId !== null && rand() < 0.8) {
      fill.run(id, kind, orderId, positionId, payload.instrument, buy || state === 'closed' ? 2 : 1,
        time(), buy ? -1.5 : null, buy ? null : pick([null, 50]), time());
      fills++;
    }
    return id;
  }

  const common = ['saved', 'refused', 'accepted', 'unknown'] as const;
  const unfilled = [...common, 'pending', 'partial', 'cancelled', 'rejected', 'operator-resolved'] as const;
  const actions = [...common, 'done'] as const;
  const ids = positions.slice(0, Math.floor(rand() * (positions.length + 1)));
  for (const positionId of ids) {
    const symbol = `S${positionId}`;
    const instrument = `etoro:${1000 + positionId}`;
    const order = { instrument, symbol, units: 2, limitRate: 105, stopLossRate: 99, takeProfitRate: 110 };
    const subject = `instrument:${instrument}`;
    if (rand() < 0.25) {
      const state = pick(unfilled);
      save('open', state, subject, order);
      if (['accepted', 'pending', 'partial', 'cancelled'].includes(state)) {
        const orderId = 1000 + intents;
        save('cancel', pick(actions), `order:${orderId}`, { orderId, instrument, symbol });
      }
      continue;
    }
    const outcome = pick(['held', 'waiting', 'venue', 'venue', 'own', 'own', 'attempt']);
    const state = outcome === 'held' || outcome === 'attempt' ? pick(['filled', 'partial-terminal'] as const) : 'filled-closed';
    const openId = save('open', state, subject, order, positionId);
    if (rand() < 0.3) save('edit', pick(actions), `position-stops:${positionId}`, { positionId, stopLossRate: 100 });
    if (outcome === 'venue') {
      venue.run(positionId, openId, instrument, time(), pick(['stop-loss', 'take-profit', 'other']), time());
      fills++;
    } else if (outcome === 'own' || outcome === 'attempt') {
      const close = outcome === 'own' ? 'closed' : pick([...unfilled, 'terminal-partial'] as const);
      save('close', close, `position:${positionId}`, { positionId, instrument }, ['closed', 'partial', 'terminal-partial'].includes(close) ? positionId : null);
    }
  }
  for (let i = 0; i < 12; i++) {
    const at = time();
    spend.run(at, at.slice(0, 10), Math.floor(rand() * 1000), 'jev', pick(['reserved', 'charged']));
  }
  return { fills, intents };
}

function otherReads(journal: Journal) {
  return [
    times.map(at => journal.tradeHistory(at)),
    positions.map(id => journal.openedAt(id)),
    journal.openExposure(), journal.ownedPositions(), journal.awaitingCloseRecord(), journal.heldUnits(),
  ];
}

function limits(count: number) {
  return Array.from({ length: count + 3 }, (_, index) => index - 1);
}

test("Formal verification (property, seeds 0x5eed to 0x6018, 300 histories): the indexed reads return the earlier reads' rows in the same order", t => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-reads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orders = join(dir, 'orders.sqlite');
  const risk = join(dir, 'risk.sqlite');
  openJournal(orders + '.empty').close();
  openRiskStore(risk + '.empty').close();
  const seen = new Set<IntentState>();
  const counts = { empty: 0, allKinds: 0, recentTies: 0, ownTies: 0, mixedTies: 0, textOrder: 0, closeSymbols: 0, mixedAttribution: 0, mixedStates: 0 };
  const spendDays = [...days, '2026-12-05'];

  for (let n = 0; n < 300; n++) {
    const seed = 0x5eed + n;
    const label = `seed ${seed}, case ${n}`;
    copyFileSync(orders + '.empty', orders);
    copyFileSync(risk + '.empty', risk);
    const journal = openJournal(orders, undefined, { recoverOwnBook: n % 2 === 0 });
    const store = openRiskStore(risk);
    const db = new DatabaseSync(orders);
    try {
      db.prepare('ATTACH DATABASE ? AS risk').run(risk);
      db.exec('BEGIN');
      const { fills, intents } = generate(db, seed);
      db.exec('COMMIT');

      const fillLimits = limits(fills);
      const intentLimits = limits(intents);
      const actualFills = fillLimits.map(limit => journal.fills(limit));
      const actualRecent = intentLimits.map(limit => journal.recent(limit));
      const unresolved = journal.unresolved();
      const spent = spendDays.map(store.spentOn);
      const other = otherReads(journal);

      db.exec(`BEGIN; ${dropJournalIndexes} DROP INDEX risk.ai_spend_day; COMMIT`);
      const earlier = earlierReads(db);
      fillLimits.forEach((limit, i) => assert.deepEqual(actualFills[i], earlier.fills(limit), `${label}, fills(${limit})`));
      intentLimits.forEach((limit, i) => assert.deepEqual(actualRecent[i], earlier.recent(limit), `${label}, recent(${limit})`));
      assert.deepEqual(unresolved, earlier.unresolved(), `${label}, unresolved`);
      assert.deepEqual(spent, spendDays.map(earlier.spentOn), `${label}, spentOn`);
      assert.deepEqual(other, otherReads(journal), `${label}, other reads`);

      const [all] = actualFills;
      const [recent] = actualRecent;
      for (const row of recent) seen.add(row.state);
      if (!recent.length) counts.empty++;
      if (new Set(recent.map(row => row.kind)).size === 4) counts.allKinds++;
      if (recent.some((r, i) => i > 0 && r.updatedAt === recent[i - 1].updatedAt && r.createdAt === recent[i - 1].createdAt)) counts.recentTies++;
      if (all.some((r, i) => i > 0 && r.intentId && all[i - 1].intentId && r.executedAt === all[i - 1].executedAt)) counts.ownTies++;
      if (all.some((r, i) => i > 0 && r.intentId && !all[i - 1].intentId && r.executedAt === all[i - 1].executedAt)) counts.mixedTies++;
      if (all.length >= 2 && !all[0].intentId && !all[1].intentId && all[0].executedAt === all[1].executedAt &&
          all[0].positionId < all[1].positionId) counts.textOrder++;
      if (all.some(r => r.intentId && r.kind === 'close' && r.symbol)) counts.closeSymbols++;
      if (all.some(r => r.strategyId) && all.some(r => r.kind === 'open' && !r.strategyId)) counts.mixedAttribution++;
      if (unresolved.some((r, i) => i > 0 && r.state < unresolved[i - 1].state)) counts.mixedStates++;
    } finally {
      db.close();
      store.close();
      journal.close();
    }
  }

  assert.deepEqual(seen, new Set(states));
  t.diagnostic(JSON.stringify(counts));
  for (const [name, count] of Object.entries(counts)) assert.ok(count >= 10, `${name} reached in only ${count} histories`);
});

// Only a full page from one side exposes a short limit on that side. At the cutoff,
// venue:9 must sort ahead of both venue:10 and open-10.
test('Formal verification (bounded, own, venue and mixed pages): fills and recent keep the earlier order across a tie at row 40', t => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-cutoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const page of ['own', 'venue', 'mixed']) {
    const path = join(dir, `${page}.sqlite`);
    const journal = openJournal(path);
    const db = new DatabaseSync(path);
    try {
      const intent = db.prepare(`INSERT INTO intents (id, kind, subject, payload, state, order_id, position_id, created_at, updated_at)
        VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?)`);
      const fill = db.prepare(`INSERT INTO fills (intent_id, kind, order_id, position_id, instrument, price, units, conversion_rate, fees_usd, executed_at, recorded_at)
        VALUES (?, 'open', ?, ?, ?, 100, 1, 1, 0, ?, ?)`);
      const venue = db.prepare(`INSERT INTO venue_closes (position_id, open_intent_id, instrument, units, close_rate, closed_at, exit,
        net_profit_usd, fees_usd, realized_pnl_cents, recorded_at) VALUES (?, ?, ?, 1, 101, ?, 'other', 1, 0, 100, ?)`);
      function add(position: number, at: string, byVenue: boolean) {
        const id = `open-${position}`;
        const instrument = `etoro:${1000 + position}`;
        const payload = JSON.stringify({ instrument, symbol: `S${position}`, units: 1 });
        const opened = byVenue ? times[0] : at;
        intent.run(id, `instrument:${instrument}`, payload, byVenue ? 'filled-closed' : 'filled', position, position, times[0], at);
        fill.run(id, position, position, instrument, opened, opened);
        if (byVenue) venue.run(position, id, instrument, at, at);
      }
      db.exec('BEGIN');
      for (let i = 0; i < 39; i++) add(100 + i, times[2], page === 'venue' || (page === 'mixed' && i % 2 === 1));
      add(9, times[1], page !== 'own');
      add(10, times[1], page === 'venue');
      add(11, times[0], true);
      db.exec('COMMIT');

      const fills = journal.fills(40);
      const recent = journal.recent(40);
      db.exec(dropJournalIndexes);
      const earlier = earlierReads(db);
      const rows = earlier.fills(41);
      const intents = earlier.recent(41);
      assert.ok(rows.length > 40 && intents.length > 40, page);
      assert.equal(rows[39].executedAt, rows[40].executedAt, page);
      assert.equal(intents[39].updatedAt, intents[40].updatedAt, page);
      assert.equal(intents[39].createdAt, intents[40].createdAt, page);
      assert.deepEqual(rows.slice(39).map(r => r.positionId), [9, 10], page);
      assert.equal(rows.slice(0, 40).filter(r => r.intentId === null).length, page === 'own' ? 0 : page === 'venue' ? 40 : 20, page);
      if (page === 'mixed') assert.deepEqual(rows.slice(39).map(r => r.intentId), [null, 'open-10']);
      assert.deepEqual(fills, earlier.fills(40), `${page} page, fills(40)`);
      assert.deepEqual(recent, earlier.recent(40), `${page} page, recent(40)`);
    } finally {
      db.close();
      journal.close();
    }
  }
});
