// The Ops monitor: a zero-token watchdog beside the trading loop. Each reading names the checks that
// are failing; when one check fails `threshold` readings in a row, the monitor switches on HALT or
// FLATTEN, as its config says for that check. It has no other authority: it never switches either
// off, never places, cancels or closes an order, and writes nothing but those two switches and its
// own state file. Turning a switch off stays an operator's act (npm run risk).
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

export const CHECKS = ['market-data', 'loop-errors', 'stuck-orders', 'unreadable'] as const;
export type CheckId = typeof CHECKS[number];
export type OpsAction = 'halt' | 'flatten';

export interface OpsConfig {
  // Readings in a row a check must fail before the monitor acts.
  threshold: number;
  // How far back each reading looks at the loop's and the poller's records.
  windowMinutes: number;
  // Loop error events within the window that make loop-errors fail.
  maxLoopErrors: number;
  actions: Record<CheckId, OpsAction>;
}

export function parseOpsConfig(value: unknown): OpsConfig {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!raw) throw new TypeError('The ops config must be a JSON object');
  const whole = (name: string, min: number, max: number) => {
    const v = raw[name];
    if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) throw new RangeError(`${name} must be a whole number from ${min} to ${max}`);
    return v as number;
  };
  const actions = raw.actions && typeof raw.actions === 'object' ? raw.actions as Record<string, unknown> : {};
  for (const check of CHECKS) if (actions[check] !== 'halt' && actions[check] !== 'flatten') throw new TypeError(`actions.${check} must be halt or flatten`);
  for (const key of Object.keys(actions)) if (!(CHECKS as readonly string[]).includes(key)) throw new TypeError(`actions names an unknown check ${key}`);
  return { threshold: whole('threshold', 2, 60), windowMinutes: whole('windowMinutes', 1, 1440), maxLoopErrors: whole('maxLoopErrors', 1, 1000), actions: actions as Record<CheckId, OpsAction> };
}

export interface OpsState {
  // Readings in a row each check has failed, up to the latest.
  streaks: Record<CheckId, number>;
  lastAt: string | null;
}

export const EMPTY_STATE: OpsState = Object.freeze({ streaks: Object.freeze(Object.fromEntries(CHECKS.map(c => [c, 0]))) as Record<CheckId, number>, lastAt: null });

export interface Assessment {
  state: OpsState;
  // The switches this reading calls for, halt first; empty when none.
  actions: OpsAction[];
  reasons: string[];
}

export function assess(prev: OpsState, reading: { at: string; failing: readonly { check: CheckId; detail: string }[] }, config: OpsConfig): Assessment {
  const failing = new Map(reading.failing.map(f => [f.check, f.detail]));
  const streaks = Object.fromEntries(CHECKS.map(c => [c, failing.has(c) ? (prev.streaks[c] ?? 0) + 1 : 0])) as Record<CheckId, number>;
  const due = CHECKS.filter(c => streaks[c] >= config.threshold);
  const actions = (['halt', 'flatten'] as const).filter(a => due.some(c => config.actions[c] === a));
  return {
    state: { streaks, lastAt: reading.at },
    actions,
    reasons: due.map(c => `${c} failed ${streaks[c]} readings in a row: ${failing.get(c)}`),
  };
}

// The switches the monitor may write, in the shape the risk engine reads (src/risk/engine.ts reads
// killSwitch and flatten from the same store keys).
export interface SwitchStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

const SWITCH_KEY: Record<OpsAction, string> = { halt: 'killSwitch', flatten: 'flatten' };

// Switches on each called-for switch not already on. A switch already on, or unreadable, is left as
// it is: the monitor never rewrites an operator's entry.
export function applyActions(store: SwitchStore, actions: readonly OpsAction[], at: Date): OpsAction[] {
  const written: OpsAction[] = [];
  for (const action of actions) {
    const current = store.get(SWITCH_KEY[action]) as { on?: unknown } | undefined | null;
    if (current !== undefined && (current === null || typeof current !== 'object' || current.on !== false)) continue;
    store.set(SWITCH_KEY[action], { on: true, by: 'ops-monitor', at: at.toISOString() });
    written.push(action);
  }
  return written;
}

export function loadState(path: string): OpsState {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_STATE;
    throw error;
  }
  const raw = JSON.parse(text) as Partial<OpsState>;
  const streaks = Object.fromEntries(CHECKS.map(c => [c, Number.isSafeInteger(raw.streaks?.[c]) ? raw.streaks![c] : 0])) as Record<CheckId, number>;
  return { streaks, lastAt: typeof raw.lastAt === 'string' ? raw.lastAt : null };
}

export function saveState(path: string, state: OpsState): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
