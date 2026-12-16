// registry/ladder.json: the promotion ladder an approved strategy climbs, paper (Demo) to pilot (Real at
// the Real route's own caps) to scale. A stage rises only by a promotion the operator signs with the
// same Ed25519 key that signs registry/approved.json, one stage at a time, and only with the parity
// evidence the rules ask for. The weekly drift check runs unattended and can only lower a stage. Each
// event carries the SHA-256 of the one before it, so an edited, removed or reordered event is refused
// when the ladder is read. The trading loop reads the ladder (src/lab/live.ts): a Demo engine trades a
// strategy from paper, a Real engine from pilot, and a demotion that takes it below the account's stage
// stops it at the next check. A pilot
// promotion does not get past the Real route's own switch and caps.

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ParityReport } from './parity.ts';
import { canonical } from './registry.ts';
import type { ApprovedEntry, OperatorKeys } from './registry.ts';

export const STAGES = ['none', 'paper', 'pilot', 'scale'] as const;
export type Stage = typeof STAGES[number];

export const LADDER_RULES = Object.freeze({
  // Trading days in tolerance a strategy needs at its current stage before it can move up...
  minDays: 30,
  // ...counted among its latest trading days at that stage, at most this many.
  windowDays: 60,
  // A live entry further than this from the backtest's entry price puts its day out of tolerance.
  toleranceBps: 50,
  // The drift check looks at this many latest trading days and lowers the stage when at least
  // driftBad of them are out of tolerance.
  driftDays: 5,
  driftBad: 2,
});
export type LadderRules = typeof LADDER_RULES;

export interface ParityEvidence {
  okDays: number;
  observedDays: number;
  firstDay: string;
  lastDay: string;
}

export interface LadderEvent {
  seq: number;
  at: string;
  strategyId: string;
  kind: 'promote' | 'demote';
  from: Stage;
  to: Stage;
  reason: string;
  evidence: ParityEvidence | null;
  // The journal digest of the approved trial a promotion was signed for (the registry entry's journal
  // sha256). A strategy id is only template name and journal sequence, so another registry could reuse
  // it for different settings; the loop trades a stage only when every promotion carries the digest of
  // the entry it reads. Absent on promotions written before this field, which then never trade.
  trial?: string;
  operator: string | null;
  // SHA-256 of the previous event's canonical JSON; empty for the first.
  prev: string;
  // The operator's signature over the event without this field; promotions only.
  signature: string | null;
}

export class LadderTamperedError extends Error {}

const unsigned = (event: LadderEvent) => Buffer.from(canonical({ ...event, signature: null }), 'utf8');
export const eventHash = (event: LadderEvent) => createHash('sha256').update(canonical(event)).digest('hex');
const rank = (stage: unknown) => STAGES.indexOf(stage as Stage);

// Each strategy's stage after replaying every event, refusing the whole ladder at the first event
// that breaks the chain or a rule: a promotion must be signed by the operator and climb one stage, a
// demotion must drop one.
export interface StageAt {
  stage: Stage;
  since: string;
  // The one trial digest every promotion so far was signed for; null when one named none or two named
  // different trials, which the loop reads as no permission and promote refuses to build on.
  trial: string | null;
}

export function replayLadder(events: readonly LadderEvent[], publicKeyPem: string): Map<string, StageAt> {
  const key = createPublicKey(publicKeyPem);
  const stages = new Map<string, StageAt>();
  events.forEach((event, i) => {
    const where = `ladder event ${i + 1}`;
    if (event.seq !== i + 1) throw new LadderTamperedError(`${where} is numbered ${event.seq}: an event was removed or moved`);
    if (event.prev !== (i === 0 ? '' : eventHash(events[i - 1]))) throw new LadderTamperedError(`${where} does not follow the event before it: the ladder changed after it was written`);
    const current = stages.get(event.strategyId)?.stage ?? 'none';
    if (event.from !== current) throw new LadderTamperedError(`${where} moves ${event.strategyId} from ${event.from}, but it was at ${current}`);
    if (event.kind === 'promote') {
      if (rank(event.to) !== rank(event.from) + 1) throw new LadderTamperedError(`${where} promotes ${event.strategyId} from ${event.from} to ${event.to}; a promotion climbs one stage`);
      let good = false;
      try { good = typeof event.signature === 'string' && verify(null, unsigned(event), key, Buffer.from(event.signature, 'base64')); } catch { good = false; }
      if (!good) throw new LadderTamperedError(`${where} promotes ${event.strategyId} without the operator's signature over it`);
    } else if (event.kind === 'demote') {
      if (rank(event.from) < 1 || rank(event.to) !== rank(event.from) - 1) throw new LadderTamperedError(`${where} moves ${event.strategyId} from ${event.from} to ${event.to}; a demotion drops one stage`);
    } else throw new LadderTamperedError(`${where} is neither a promotion nor a demotion`);
    const before = stages.get(event.strategyId);
    const named = typeof event.trial === 'string' && event.trial !== '' ? event.trial : null;
    const trial = event.kind !== 'promote' ? before?.trial ?? null : before === undefined ? named : before.trial === named ? named : null;
    stages.set(event.strategyId, { stage: event.to, since: event.at, trial });
  });
  return stages;
}

export function loadLadder(path: string, publicKeyPem: string): { events: LadderEvent[]; stages: Map<string, StageAt> } {
  if (!existsSync(path)) return { events: [], stages: new Map() };
  let parsed: { format?: unknown; events?: unknown };
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new LadderTamperedError('registry/ladder.json is not JSON'); }
  if (!parsed || parsed.format !== 1 || !Array.isArray(parsed.events)) throw new LadderTamperedError('registry/ladder.json is not a ladder');
  const events = parsed.events as LadderEvent[];
  return { events, stages: replayLadder(events, publicKeyPem) };
}

function append(path: string, events: readonly LadderEvent[], event: LadderEvent): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ format: 1, events: [...events, event] }, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export interface ParityDay {
  day: string;
  ok: boolean;
  why: string | null;
}

// One verdict per trading day after `afterDay`, from the parity replay: a day is in tolerance when
// every trade either side entered that day was entered by both, at entry prices within the
// tolerance. Days before the first live entry are not compared by the replay, so they are left out;
// a strategy with no live trade has no parity days at all.
export function parityDays(report: ParityReport, tradingDays: readonly string[], afterDay: string, toleranceBps: number): ParityDay[] {
  if (report.status !== 'compared' || report.from === null) return [];
  const start = report.from > afterDay ? report.from : afterDay;
  return [...new Set(tradingDays)].sort().filter(day => day > afterDay && day >= start && (report.to === null || day <= report.to)).map(day => {
    const rows = report.rows.filter(row => row.entryDate === day);
    // The replay gives an entry difference only to a trade both sides entered.
    const off = rows.find(row => row.entryDiffBps === null || Math.abs(row.entryDiffBps) > toleranceBps);
    if (!off) return { day, ok: true, why: null };
    const why = !off.live ? `${off.symbol}: the backtest entered and live did not`
      : !off.backtest ? `${off.symbol}: live entered and the backtest did not`
      : `${off.symbol}: live entry ${off.entryDiffBps} bps from the backtest's`;
    return { day, ok: false, why };
  });
}

export function parityEvidence(days: readonly ParityDay[], rules: LadderRules): ParityEvidence | null {
  const window = days.slice(-rules.windowDays);
  if (window.length === 0) return null;
  return { okDays: window.filter(d => d.ok).length, observedDays: window.length, firstDay: window[0].day, lastDay: window[window.length - 1].day };
}

export interface PromoteRequest {
  path: string;
  strategyId: string;
  operator: string;
  now: Date;
  registry: readonly ApprovedEntry[];
  // The strategy's parity days, from the replay of its live fills; unused for the paper entry.
  days: readonly ParityDay[];
  // The stage whose account's fills `days` replays.
  judged?: Stage;
  rules?: LadderRules;
}

// The ladder is read again to decide, and days from one stage's account say nothing about another's.
function assertJudged(strategyId: string, judged: Stage | undefined, stage: Stage): void {
  if (judged !== undefined && judged !== stage) throw new Error(`${strategyId} moved from ${judged} to ${stage} on the ladder while its fills were replayed; run the command again`);
}

// Parity dates are UTC days. Bound the history before taking either window so future days
// cannot displace days that already count.
function daysAtStage(days: readonly ParityDay[], since: string, decidedAt: string): ParityDay[] {
  const after = since.slice(0, 10);
  const through = decidedAt.slice(0, 10);
  return days.filter(d => d.day > after && d.day <= through);
}

// Moves a strategy up one stage under the operator's signature. Paper needs the strategy in the
// signed registry; pilot and scale need `minDays` trading days in tolerance among the latest
// `windowDays` at the current stage.
export function promote(request: PromoteRequest, keys: OperatorKeys): LadderEvent {
  const rules = request.rules ?? LADDER_RULES;
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(request.operator)) throw new Error('Name the operator promoting, in letters, digits, spaces, dots, hyphens or underscores');
  const publicKeyPem = keys.publicKeyPem();
  const { events, stages } = loadLadder(request.path, publicKeyPem);
  if (!request.registry.some(entry => entry.strategyId === request.strategyId)) throw new Error(`${request.strategyId} is not in the signed registry; only an approved strategy goes on the ladder`);
  const at = stages.get(request.strategyId);
  const from = at?.stage ?? 'none';
  assertJudged(request.strategyId, request.judged, from);
  if (from === 'scale') throw new Error(`${request.strategyId} is already at scale, the top stage`);
  const to = STAGES[rank(from) + 1];
  const decidedAt = request.now.toISOString();
  let evidence: ParityEvidence | null = null;
  if (from !== 'none') {
    evidence = parityEvidence(daysAtStage(request.days, at!.since, decidedAt), rules);
    if (!evidence || evidence.okDays < rules.minDays) {
      throw new Error(`${request.strategyId} has ${evidence?.okDays ?? 0} trading days in parity tolerance at ${from} among its latest ${evidence?.observedDays ?? 0}; ${to} needs ${rules.minDays} among the latest ${rules.windowDays}`);
    }
  }
  const approved = request.registry.find(entry => entry.strategyId === request.strategyId)!;
  // A stage earned for another trial, or for none, cannot be built on: the loop would read the mixed
  // history as no permission at all, so the promotion is refused before it is signed.
  if (at && at.trial !== approved.journal.sha256) throw new Error(`${request.strategyId} reached ${from} on promotions not all signed for this approved trial; promoting it would leave it unable to trade`);
  const event: LadderEvent = {
    seq: events.length + 1, at: decidedAt, strategyId: request.strategyId, kind: 'promote', from, to, trial: approved.journal.sha256,
    reason: from === 'none' ? 'approved in the signed registry' : `${evidence!.okDays} of ${evidence!.observedDays} trading days in parity tolerance`,
    evidence, operator: request.operator, prev: events.length === 0 ? '' : eventHash(events[events.length - 1]), signature: null,
  };
  event.signature = sign(null, unsigned(event), createPrivateKey(keys.privateKeyPem())).toString('base64');
  replayLadder([...events, event], publicKeyPem);
  append(request.path, events, event);
  return event;
}

export interface DriftRequest {
  path: string;
  strategyId: string;
  now: Date;
  // The approved trial's digest whose live fills `days` replays; the stage must have been earned for it.
  trial: string;
  days: readonly ParityDay[];
  judged?: Stage;
  rules?: LadderRules;
}

// The weekly drift check: lowers the strategy one stage when at least `driftBad` of its latest
// `driftDays` trading days at its stage are out of tolerance. Only days after the strategy reached its
// stage count, so one bad stretch lowers it once. Returns null when nothing changes.
export function demoteForDrift(request: DriftRequest, publicKeyPem: string): LadderEvent | null {
  const rules = request.rules ?? LADDER_RULES;
  const { events, stages } = loadLadder(request.path, publicKeyPem);
  const at = stages.get(request.strategyId);
  assertJudged(request.strategyId, request.judged, at?.stage ?? 'none');
  if (!at || at.stage === 'none') return null;
  // Fills of another trial under the same id cannot show this trial's stage drifting, nor excuse it.
  if (at.trial !== request.trial) throw new Error(`${request.strategyId} reached ${at.stage} on promotions not all signed for the trial whose fills were replayed; its drift cannot be judged from them`);
  const decidedAt = request.now.toISOString();
  const latest = daysAtStage(request.days, at.since, decidedAt).slice(-rules.driftDays);
  const bad = latest.filter(d => !d.ok);
  if (bad.length < rules.driftBad) return null;
  const event: LadderEvent = {
    seq: events.length + 1, at: decidedAt, strategyId: request.strategyId, kind: 'demote', from: at.stage, to: STAGES[rank(at.stage) - 1],
    reason: `drift: ${bad.length} of the latest ${latest.length} trading days out of parity tolerance (${bad.map(d => `${d.day} ${d.why}`).join('; ')})`,
    evidence: null, operator: null, prev: events.length === 0 ? '' : eventHash(events[events.length - 1]), signature: null,
  };
  replayLadder([...events, event], publicKeyPem);
  append(request.path, events, event);
  return event;
}
