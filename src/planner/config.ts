import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertModelAllowed } from '../llm/models.ts';
import { MARKET_TIME } from '../schedule/config.ts';

export const DEFAULT_PLANNER_CONFIG_PATH = fileURLToPath(new URL('../../config/planner.json', import.meta.url));

// providers routes each role by config/llm.json to any provider; claude-cli and claude-api keep
// every role on one Claude route.
export const PLANNER_ROLES = ['analyst', 'researcher', 'manager'] as const;

export const PLANNER_MODES = ['claude-cli', 'claude-api', 'providers', 'jev-only'] as const;
export type PlannerMode = typeof PLANNER_MODES[number];
export type LlmPlannerMode = Exclude<PlannerMode, 'jev-only'>;

export interface RoleModels {
  analyst: string;
  researcher: string;
  manager: string;
}

export interface RoleTokens {
  analyst: number;
  researcher: number;
  manager: number;
}

export interface ScheduleConfig {
  ukTime: string;
  usTime: string;
  // 'market' reads ukTime in London time and usTime in New York time; any other value is an IANA time
  // zone both times are read in.
  timeZone: string;
  windowMinutes: number;
}

export interface PlannerConfig {
  mode: PlannerMode;
  fallbackToJev: boolean;
  jevFallbackCanPermitBuys: boolean;
  cliModels: RoleModels;
  apiModels: RoleModels;
  maxOutputTokens: RoleTokens;
  schedule: ScheduleConfig;
  timeoutMs: number;
  maxOutputBytes: number;
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;
const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function parseModels(value: unknown, label: string, provider: 'claude-cli' | 'anthropic-api'): RoleModels {
  const obj = asObject(value, label);
  const roles = ['analyst', 'researcher', 'manager'] as const;
  for (const key of Object.keys(obj)) {
    if (!(roles as readonly string[]).includes(key)) throw new TypeError(`Unknown ${label} key ${key}`);
  }
  const out = {} as RoleModels;
  for (const role of roles) {
    const model = obj[role];
    if (typeof model !== 'string' || !MODEL_NAME.test(model)) {
      throw new RangeError(`${label}.${role} must be a valid Claude model name or alias`);
    }
    assertModelAllowed(provider, model, false);
    out[role] = model;
  }
  return out;
}

function parseTokens(value: unknown): RoleTokens {
  const obj = asObject(value, 'maxOutputTokens');
  const roles = ['analyst', 'researcher', 'manager'] as const;
  for (const key of Object.keys(obj)) {
    if (!(roles as readonly string[]).includes(key)) throw new TypeError(`Unknown maxOutputTokens key ${key}`);
  }
  const out = {} as RoleTokens;
  for (const role of roles) {
    const n = obj[role];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 64 || n > 16384) {
      throw new RangeError(`maxOutputTokens.${role} must be a whole number from 64 to 16384`);
    }
    out[role] = n;
  }
  return out;
}

function parseSchedule(value: unknown): ScheduleConfig {
  const obj = asObject(value, 'schedule');
  const allowed = new Set(['ukTime', 'usTime', 'timeZone', 'windowMinutes']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown schedule key ${key}`);
  }
  if (typeof obj.ukTime !== 'string' || !CLOCK_TIME.test(obj.ukTime)) {
    throw new RangeError('schedule.ukTime must be HH:MM (24-hour)');
  }
  if (typeof obj.usTime !== 'string' || !CLOCK_TIME.test(obj.usTime)) {
    throw new RangeError('schedule.usTime must be HH:MM (24-hour)');
  }
  if (typeof obj.timeZone !== 'string' || obj.timeZone.trim() === '') {
    throw new TypeError(`schedule.timeZone must be "${MARKET_TIME}" or an IANA time zone name`);
  }
  // Validate the time zone with Intl so an unknown zone fails at load time.
  if (obj.timeZone !== MARKET_TIME) new Intl.DateTimeFormat('en-GB', { timeZone: obj.timeZone });
  if (typeof obj.windowMinutes !== 'number' || !Number.isInteger(obj.windowMinutes) || obj.windowMinutes < 1 || obj.windowMinutes > 180) {
    throw new RangeError('schedule.windowMinutes must be a whole number from 1 to 180');
  }
  return {
    ukTime: obj.ukTime,
    usTime: obj.usTime,
    timeZone: obj.timeZone,
    windowMinutes: obj.windowMinutes,
  };
}

export function parsePlannerConfig(value: unknown): PlannerConfig {
  const obj = asObject(value, 'Planner config');
  const known = new Set(['mode', 'fallbackToJev', 'jevFallbackCanPermitBuys', 'cliModels', 'apiModels', 'maxOutputTokens', 'schedule', 'timeoutMs', 'maxOutputBytes']);
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) throw new TypeError(`Unknown planner setting ${key}`);
  }
  if (typeof obj.mode !== 'string' || !(PLANNER_MODES as readonly string[]).includes(obj.mode)) {
    throw new TypeError(`Planner mode must be one of ${PLANNER_MODES.join(', ')}`);
  }
  if (typeof obj.fallbackToJev !== 'boolean') {
    throw new TypeError('Planner setting fallbackToJev must be a boolean');
  }
  if (typeof obj.jevFallbackCanPermitBuys !== 'boolean') {
    throw new TypeError('Planner setting jevFallbackCanPermitBuys must be a boolean');
  }
  if (typeof obj.timeoutMs !== 'number' || !Number.isInteger(obj.timeoutMs) || obj.timeoutMs < 1000 || obj.timeoutMs > 600_000) {
    throw new RangeError('Planner setting timeoutMs must be a whole number from 1000 to 600000');
  }
  if (typeof obj.maxOutputBytes !== 'number' || !Number.isInteger(obj.maxOutputBytes) || obj.maxOutputBytes < 1024 || obj.maxOutputBytes > 4 * 1024 * 1024) {
    throw new RangeError('Planner setting maxOutputBytes must be a whole number from 1024 to 4194304');
  }
  return {
    mode: obj.mode as PlannerMode,
    fallbackToJev: obj.fallbackToJev,
    jevFallbackCanPermitBuys: obj.jevFallbackCanPermitBuys,
    cliModels: parseModels(obj.cliModels, 'cliModels', 'claude-cli'),
    apiModels: parseModels(obj.apiModels, 'apiModels', 'anthropic-api'),
    maxOutputTokens: parseTokens(obj.maxOutputTokens),
    schedule: parseSchedule(obj.schedule),
    timeoutMs: obj.timeoutMs,
    maxOutputBytes: obj.maxOutputBytes,
  };
}

export function loadPlannerConfig(path = DEFAULT_PLANNER_CONFIG_PATH): PlannerConfig {
  return parsePlannerConfig(JSON.parse(readFileSync(path, 'utf8')));
}
