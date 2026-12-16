// Intent: the approved Phase 3 scope - per-strategy 30 to 60 trading day paper parity tracking and a
// weekly drift auto-demotion, bridging the Demo week and the human-gated Real promotion. The trading
// days are the generated AAPL daily bars (src/fixtures/generated-candles.json); the operator keys are
// scratch Ed25519 pairs standing in for the Credential Manager entries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical } from './registry.ts';
import type { ApprovedEntry, OperatorKeys } from './registry.ts';
import { demoteForDrift, eventHash, LADDER_RULES, LadderTamperedError, loadLadder, parityDays, promote, replayLadder, STAGES } from './ladder.ts';
import type { LadderEvent, ParityDay, Stage } from './ladder.ts';
import type { ParityReport } from './parity.ts';

const scratchKeys = (): OperatorKeys => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKeyPem: () => priv, publicKeyPem: () => pub };
};
const OPERATOR = scratchKeys();
const STRANGER = scratchKeys();

const candles = JSON.parse(readFileSync(new URL('../fixtures/generated-candles.json', import.meta.url), 'utf8')) as { cases: { AAPL: { daily: { fromDate: string }[] } } };
const TRADING_DAYS = candles.cases.AAPL.daily.map(b => b.fromDate.slice(0, 10)).sort();
const REGISTRY = [{ strategyId: 'pullback@3', approvedAt: '2026-09-09T18:00:00.000Z', operator: 'operator', journal: { seq: 3, sha256: 'a'.repeat(64) },
  template: { id: 'pullback', kind: 'pullback' }, chosen: { emaPeriod: 20, stopAtr: 1.5, targetAtr: 3 }, dataDigest: 'b'.repeat(64), costs: { venue: 'etoro' } }] as ApprovedEntry[];

function tempLadder(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'registry', 'ladder.json');
}
const days = (from: number, verdicts: boolean[]): ParityDay[] => verdicts.map((ok, i) => ({ day: TRADING_DAYS[from + i], ok, why: ok ? null : 'AAPL: the backtest entered and live did not' }));

// Formal verification (bounded check): "A strategy's stage rises only by a promotion carrying the
// operator's signature, one stage at a time; an unsigned event can only lower it." Every sequence of up
// to twelve events, each one of six kinds - a signed promotion, an unsigned one, one signed by another
// key, a signed promotion that skips a stage, a demotion, and a demotion that raises - each correctly
// chained to the one before, replayed by the real reader. Whether each event is allowed and the
// stage after it are worked out from the stage alone.
test('Formal ladder: a stage rises only through a signed one-stage promotion, and unsigned events only lower it', () => {
  type Kind = 'signed' | 'unsigned' | 'stranger' | 'skip' | 'demote' | 'demote-up';
  const KINDS: Kind[] = ['signed', 'unsigned', 'stranger', 'skip', 'demote', 'demote-up'];
  const at = (n: number) => STAGES[Math.max(0, Math.min(3, n))] as Stage;
  const allowed = (kind: Kind, stage: number) => (kind === 'signed' && stage < 3) || (kind === 'demote' && stage > 0);
  const build = (kind: Kind, stage: number, prior: LadderEvent[]): LadderEvent => {
    const promoting = kind === 'signed' || kind === 'unsigned' || kind === 'stranger' || kind === 'skip';
    const to = kind === 'skip' ? (STAGES[stage + 2] ?? 'beyond scale') as Stage : kind === 'demote' ? at(stage - 1) : at(stage + 1);
    const event: LadderEvent = { seq: prior.length + 1, at: `2026-10-${String(prior.length + 1).padStart(2, '0')}T15:00:00.000Z`, strategyId: 'pullback@3', kind: promoting ? 'promote' : 'demote',
      from: STAGES[stage], to, reason: kind, evidence: null, operator: promoting ? 'operator' : null, prev: prior.length === 0 ? '' : eventHash(prior[prior.length - 1]), signature: null };
    const signer = kind === 'stranger' ? STRANGER : kind === 'unsigned' || !promoting ? null : OPERATOR;
    if (signer) event.signature = sign(null, Buffer.from(canonical(event), 'utf8'), signer.privateKeyPem()).toString('base64');
    return event;
  };
  let sequences = 0;
  let rises = 0;
  const walk = (prior: LadderEvent[], stage: number) => {
    if (prior.length === 12) return;
    for (const kind of KINDS) {
      const event = build(kind, stage, prior);
      const events = [...prior, event];
      sequences += 1;
      if (!allowed(kind, stage)) {
        assert.throws(() => replayLadder(events, OPERATOR.publicKeyPem()), LadderTamperedError, `${events.map(e => e.reason).join(',')}`);
        continue;
      }
      const next = kind === 'signed' ? stage + 1 : stage - 1;
      assert.equal(replayLadder(events, OPERATOR.publicKeyPem()).get('pullback@3')!.stage, STAGES[next]);
      if (next > stage) rises += 1;
      walk(events, next);
    }
  };
  walk([], 0);
  // Six kinds after each of the 376 allowed histories of up to eleven events (walks over four stages).
  assert.equal(sequences, 6 * 376);
  assert.ok(rises > 0);
});

test('Spec ladder promotion: paper needs the signed registry; pilot needs 30 of the latest 60 trading days in parity tolerance', t => {
  const path = tempLadder(t);
  const request = { path, strategyId: 'pullback@3', operator: 'operator', registry: REGISTRY, days: [] as ParityDay[] };
  assert.throws(() => promote({ ...request, strategyId: 'breakout@4', now: new Date('2026-09-10T18:00:00Z') }, OPERATOR), /breakout@4 is not in the signed registry/);
  const paper = promote({ ...request, now: new Date('2026-09-10T18:00:00Z') }, OPERATOR);
  assert.deepEqual([paper.from, paper.to, paper.evidence], ['none', 'paper', null]);

  // 30 days in tolerance followed by 30 out: exactly 30 of the latest 60.
  const thirty = days(0, [...Array(30).fill(true), ...Array(30).fill(false)]);
  assert.throws(() => promote({ ...request, days: thirty.slice(0, 29), now: new Date('2026-12-04T18:00:00Z') }, OPERATOR), /has 29 trading days in parity tolerance at paper among its latest 29; pilot needs 30 among the latest 60/);
  // A day observed before the paper promotion does not count toward it.
  assert.throws(() => promote({ ...request, days: [{ day: '2026-09-10', ok: true, why: null }, ...thirty.slice(0, 29)], now: new Date('2026-12-04T18:00:00Z') }, OPERATOR), /has 29 trading days/);
  const pilot = promote({ ...request, days: thirty, now: new Date('2026-12-04T18:00:00Z') }, OPERATOR);
  assert.deepEqual([pilot.from, pilot.to, pilot.evidence], ['paper', 'pilot', { okDays: 30, observedDays: 60, firstDay: '2026-09-11', lastDay: '2026-12-03' }]);
  assert.equal(loadLadder(path, OPERATOR.publicKeyPem()).stages.get('pullback@3')!.stage, 'pilot');
});

test('Spec ladder promotion: the first qualifying day falls out of the latest 60 only when day 61 arrives', t => {
  const path = tempLadder(t);
  const request = { path, strategyId: 'pullback@3', operator: 'operator', registry: REGISTRY };
  promote({ ...request, days: [], now: new Date('2026-09-10T18:00:00Z') }, OPERATOR);
  const verdicts = days(0, [...Array(30).fill(true), ...Array(30).fill(false)]);
  const history = [...verdicts, { day: '2026-12-04', ok: false, why: 'AAPL: live entry 75 bps from the backtest\'s' }];
  assert.throws(() => promote({ ...request, days: history, now: new Date('2026-12-05T18:00:00Z') }, OPERATOR), /has 29 trading days in parity tolerance at paper among its latest 60/);
  // As of 3 December, the next day's mismatch must not displace the first qualifying day.
  const event = promote({ ...request, days: history, now: new Date('2026-12-03T22:00:00Z') }, OPERATOR);
  assert.equal(event.to, 'pilot');
});

// The ladder's decision-date rule: at each threshold, try both verdicts on the decision day
// and every sequence of zero to two later verdicts. Only the decision day's verdict can tip it.
const futureVerdicts = [[], [true], [false], [true, true], [true, false], [false, true], [false, false]];

test('Formal ladder promotion: future days cannot supply the thirtieth qualifying day or enter the signed evidence', t => {
  for (const todayOK of [false, true]) for (const future of futureVerdicts) {
    const path = tempLadder(t);
    const strategy = { path, strategyId: 'pullback@3', operator: 'operator', registry: REGISTRY };
    promote({ ...strategy, now: new Date('2026-09-10T18:00:00Z'), days: [] }, OPERATOR);
    const request = { ...strategy, now: new Date('2026-10-22T23:59:59Z'), days: days(0, [...Array(29).fill(true), todayOK, ...future]) };
    if (todayOK) {
      const event = promote(request, OPERATOR);
      assert.deepEqual(event.evidence, { okDays: 30, observedDays: 30, firstDay: '2026-09-11', lastDay: '2026-10-22' });
    } else {
      const before = readFileSync(path, 'utf8');
      assert.throws(() => promote(request, OPERATOR), /has 29 trading days in parity tolerance at paper among its latest 30;/);
      assert.equal(readFileSync(path, 'utf8'), before);
    }
  }
});

test('Formal ladder drift: future days cannot cause or hide a second mismatch in the latest five', t => {
  for (const todayOK of [false, true]) for (const future of futureVerdicts) {
    const path = tempLadder(t);
    const strategyId = 'pullback@3';
    promote({ path, strategyId, operator: 'operator', registry: REGISTRY, now: new Date('2026-09-10T18:00:00Z'), days: [] }, OPERATOR);
    const before = readFileSync(path, 'utf8');
    const history = days(0, [false, true, true, true, todayOK, ...future]);
    const event = demoteForDrift({ path, strategyId, trial: REGISTRY[0].journal.sha256, now: new Date('2026-09-17T22:00:00Z'), days: history }, OPERATOR.publicKeyPem());
    if (todayOK) {
      assert.equal(event, null);
      assert.equal(readFileSync(path, 'utf8'), before);
    } else {
      assert.ok(event);
      assert.equal(event.to, 'none');
      assert.match(event.reason, /2 of the latest 5 .*2026-09-11 .*2026-09-17 /);
    }
  }
});

test('Spec ladder drift: two days out of tolerance in the latest five lower the stage once, without the operator', t => {
  const path = tempLadder(t);
  const request = { path, strategyId: 'pullback@3', operator: 'operator', registry: REGISTRY };
  promote({ ...request, days: [], now: new Date('2026-09-10T18:00:00Z') }, OPERATOR);
  promote({ ...request, days: days(0, Array(30).fill(true)), now: new Date('2026-10-22T18:00:00Z') }, OPERATOR);
  const pilotDays = TRADING_DAYS.filter(d => d > '2026-10-22');
  const oneBad: ParityDay[] = pilotDays.map((day, i) => (i === pilotDays.length - 2 ? { day, ok: false, why: 'AAPL: live entry 75 bps from the backtest\'s' } : { day, ok: true, why: null }));
  assert.equal(demoteForDrift({ path, strategyId: 'pullback@3', trial: 'a'.repeat(64), now: new Date('2026-12-04T21:00:00Z'), days: oneBad }, OPERATOR.publicKeyPem()), null);
  const twoBad = oneBad.map((d, i) => (i === pilotDays.length - 4 ? { ...d, ok: false, why: 'AAPL: live entered and the backtest did not' } : d));
  const event = demoteForDrift({ path, strategyId: 'pullback@3', trial: 'a'.repeat(64), now: new Date('2026-12-04T21:00:00Z'), days: twoBad }, OPERATOR.publicKeyPem());
  assert.deepEqual([event?.kind, event?.from, event?.to, event?.signature], ['demote', 'pilot', 'paper', null]);
  assert.equal(event!.reason, `drift: 2 of the latest 5 trading days out of parity tolerance (${pilotDays.at(-4)} AAPL: live entered and the backtest did not; ${pilotDays.at(-2)} AAPL: live entry 75 bps from the backtest's)`);
  assert.equal(demoteForDrift({ path, strategyId: 'pullback@3', trial: 'a'.repeat(64), now: new Date('2026-12-05T21:00:00Z'), days: twoBad }, OPERATOR.publicKeyPem()), null, 'the same bad days do not lower it again');
  assert.equal(loadLadder(path, OPERATOR.publicKeyPem()).stages.get('pullback@3')!.stage, 'paper');
});

test('Spec ladder drift: fills of another trial under the same id cannot lower the stage, and the ladder file is left as it was', t => {
  const path = tempLadder(t);
  const request = { path, strategyId: 'pullback@3', operator: 'operator', registry: REGISTRY };
  promote({ ...request, days: [], now: new Date('2026-09-10T18:00:00Z') }, OPERATOR);
  const before = readFileSync(path, 'utf8');
  assert.throws(() => demoteForDrift({ path, strategyId: 'pullback@3', trial: 'e'.repeat(64), now: new Date('2026-12-04T21:00:00Z'), days: days(0, [false, false, false, false, false]) }, OPERATOR.publicKeyPem()), /drift cannot be judged/);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('Spec ladder tampering: an edited, removed or reordered event refuses the whole ladder', t => {
  const path = tempLadder(t);
  const request = { path, strategyId: 'pullback@3', operator: 'operator', registry: REGISTRY };
  promote({ ...request, days: [], now: new Date('2026-09-10T18:00:00Z') }, OPERATOR);
  promote({ ...request, days: days(0, Array(30).fill(true)), now: new Date('2026-10-22T18:00:00Z') }, OPERATOR);
  demoteForDrift({ path, strategyId: 'pullback@3', trial: 'a'.repeat(64), now: new Date('2026-12-04T21:00:00Z'), days: days(42, [true, true, true, false, false]) }, OPERATOR.publicKeyPem());
  const file = JSON.parse(readFileSync(path, 'utf8')) as { format: 1; events: LadderEvent[] };
  const tampered = (events: LadderEvent[]) => { writeFileSync(path, JSON.stringify({ format: 1, events })); return () => loadLadder(path, OPERATOR.publicKeyPem()); };
  assert.throws(tampered([{ ...file.events[0], reason: 'approved' }, ...file.events.slice(1)]), /ladder event 1 promotes pullback@3 without the operator's signature/);
  assert.throws(tampered([file.events[0], { ...file.events[1], reason: 'approved' }, file.events[2]]), /ladder event 2 promotes pullback@3 without the operator's signature/);
  assert.throws(tampered(file.events.slice(0, 2).concat({ ...file.events[2], to: 'pilot' })), /ladder event 3 moves pullback@3 from pilot to pilot; a demotion drops one stage/);
  assert.throws(tampered([file.events[0], file.events[2]]), /ladder event 2 is numbered 3/);
  assert.throws(tampered([file.events[1], file.events[0], file.events[2]]), /ladder event 1 is numbered 2/);
  assert.throws(tampered(file.events.slice(0, 2).map(e => e.seq === 2 ? { ...e, evidence: { ...e.evidence!, okDays: 60 } } : e)), /ladder event 2 promotes pullback@3 without the operator's signature/);
  assert.equal(tampered(file.events)().stages.get('pullback@3')!.stage, 'paper', 'the untouched ladder reads');

  // An unsigned demotion edited in the middle is caught by the event after it.
  const again = tempLadder(t);
  promote({ ...request, path: again, days: [], now: new Date('2026-09-10T18:00:00Z') }, OPERATOR);
  demoteForDrift({ path: again, strategyId: 'pullback@3', trial: 'a'.repeat(64), now: new Date('2026-09-18T21:00:00Z'), days: days(0, [true, false, true, false, true]) }, OPERATOR.publicKeyPem());
  promote({ ...request, path: again, days: [], now: new Date('2026-09-21T18:00:00Z') }, OPERATOR);
  const chain = (JSON.parse(readFileSync(again, 'utf8')) as { events: LadderEvent[] }).events;
  assert.deepEqual(chain.map(e => `${e.from}>${e.to}`), ['none>paper', 'paper>none', 'none>paper']);
  writeFileSync(again, JSON.stringify({ format: 1, events: [chain[0], { ...chain[1], reason: 'operator request' }, chain[2]] }));
  assert.throws(() => loadLadder(again, OPERATOR.publicKeyPem()), /ladder event 3 does not follow the event before it/);
});

test('Spec ladder parity days: a day is in tolerance only when both sides entered the same trades within the tolerance', () => {
  const row = (entryDate: string, live: boolean, backtest: boolean, entryDiffBps: number | null) => ({ symbol: 'AAPL', entryDate, live: live ? { symbol: 'AAPL', positionId: 3384520391, entryDate, entryPrice: 238.5, exitDate: null, exitPrice: null, exitReason: null } : null,
    backtest: backtest ? { symbol: 'AAPL', entryDate, entryPrice: 238.38, exitDate: '2026-11-20', exitPrice: 248.04, reason: 'target' } : null, entryDiffBps, exitDiffBps: null, sameExitDate: null });
  const report = { strategyId: 'pullback@3', status: 'compared', from: '2026-11-16', to: '2026-11-20', matched: 2, liveOnly: 1, backtestOnly: 1, meanAbsEntryDiffBps: 37.5,
    rows: [row('2026-11-16', true, true, 5), row('2026-11-17', false, true, null), row('2026-11-18', true, true, 70), row('2026-11-20', true, false, null)] } as unknown as ParityReport;
  assert.deepEqual(parityDays(report, TRADING_DAYS, '2026-11-13', LADDER_RULES.toleranceBps), [
    { day: '2026-11-16', ok: true, why: null },
    { day: '2026-11-17', ok: false, why: 'AAPL: the backtest entered and live did not' },
    { day: '2026-11-18', ok: false, why: 'AAPL: live entry 70 bps from the backtest\'s' },
    { day: '2026-11-19', ok: true, why: null },
    { day: '2026-11-20', ok: false, why: 'AAPL: live entered and the backtest did not' },
  ]);
  assert.deepEqual(parityDays({ ...report, status: 'no-live-trades', from: null, to: null, rows: [] }, TRADING_DAYS, '2026-11-13', 50), []);
});