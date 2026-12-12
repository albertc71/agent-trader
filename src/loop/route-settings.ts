// Reads and saves the settings the desktop app may change: the planner mode in config/planner.json,
// each role's provider, model and effort in config/llm.json, and the one-time update of an old planning
// time below. Risk limits and the AI spend cap live in config/risk.json, which nothing here reads or
// writes. A save is checked with the same loaders npm start uses before any file is touched, and each
// file is replaced whole by a rename.
import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseLlmConfig } from '../llm/config.ts';
import { EFFORTS, PROVIDERS } from '../llm/models.ts';
import { parsePlannerConfig, PLANNER_MODES, type ScheduleConfig } from '../planner/config.ts';
import { MARKET_TIME } from '../schedule/config.ts';

export interface RouteSettingsPaths {
  plannerConfigPath: string;
  llmConfigPath: string;
}

export interface RoleRoute {
  provider: string;
  model: string;
  effort: string;
  maxOutputTokens: number;
  endpoint?: string;
}

export interface RouteSettings {
  mode: string;
  modes: readonly string[];
  providers: readonly string[];
  efforts: readonly string[];
  roles: Record<string, RoleRoute>;
}

export interface RouteEdit {
  mode: string;
  roles: Record<string, { provider: string; model: string; effort: string }>;
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;

export function readRouteSettings(paths: RouteSettingsPaths): RouteSettings {
  const planner = readJson(paths.plannerConfigPath);
  const llm = readJson(paths.llmConfigPath);
  return { mode: planner.mode, modes: PLANNER_MODES, providers: PROVIDERS, efforts: EFFORTS, roles: llm.roles ?? {} };
}

// One role per line, as config/llm.json is written by hand, so a save keeps the file readable and its
// diff small.
function formatLlm(llm: Record<string, any>): string {
  const lines = Object.entries(llm).map(([key, value]) => {
    if (key !== 'roles') return `  ${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replace(/\n/g, '\n  ')}`;
    const roles = Object.entries(value as Record<string, Record<string, unknown>>)
      .map(([role, route]) => `    ${JSON.stringify(role)}: { ${Object.entries(route).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`);
    return `  "roles": {\n${roles.join(',\n')}\n  }`;
  });
  return `{\n${lines.join(',\n')}\n}\n`;
}

// Keeps the file's own line endings, so a checkout with Windows line endings shows only the changed lines.
function replaceFile(path: string, text: string): void {
  const crlf = readFileSync(path, 'utf8').includes('\r\n');
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, crlf ? text.replace(/\n/g, '\r\n') : text);
  renameSync(temporary, path);
}

// Throws the loader's own message when the edit is refused, before anything is written. Answers which
// files changed; a saved route applies when the engine next starts.
export function saveRouteSettings(paths: RouteSettingsPaths, edit: RouteEdit): { changed: string[] } {
  const planner = readJson(paths.plannerConfigPath);
  const llm = readJson(paths.llmConfigPath);
  const nextPlanner = { ...planner, mode: edit.mode };
  const nextRoles: Record<string, Record<string, unknown>> = { ...llm.roles };
  for (const [role, route] of Object.entries(edit.roles)) {
    if (!Object.hasOwn(nextRoles, role)) throw new RangeError(`config/llm.json has no role ${role} to change`);
    nextRoles[role] = { ...nextRoles[role], provider: route.provider, model: route.model, effort: route.effort };
  }
  const nextLlm = { ...llm, roles: nextRoles };
  parsePlannerConfig(nextPlanner);
  parseLlmConfig(nextLlm);

  const changed: string[] = [];
  const llmText = formatLlm(nextLlm);
  if (JSON.stringify(nextLlm) !== JSON.stringify(llm)) {
    replaceFile(paths.llmConfigPath, llmText);
    changed.push(paths.llmConfigPath);
  }
  if (nextPlanner.mode !== planner.mode) {
    replaceFile(paths.plannerConfigPath, `${JSON.stringify(nextPlanner, null, 2)}\n`);
    changed.push(paths.plannerConfigPath);
  }
  return { changed };
}

// The planner schedule config/planner.json shipped with before the US plan moved to New York time. An
// installed app keeps its own copy of planner.json, so a copy made then still holds it, and its 14:00
// London US time comes after New York opens in the weeks when the US and UK clocks change on different dates.
const OLD_PLANNER_SCHEDULE: Readonly<ScheduleConfig> = Object.freeze({ ukTime: '07:30', usTime: '14:00', timeZone: 'Europe/London', windowMinutes: 30 });
// What the update writes over it: the US time on New York's clock. ukTime stays 07:30, read on London's.
const PLANNER_TIME_UPDATE: Readonly<Pick<ScheduleConfig, 'usTime' | 'timeZone'>> = Object.freeze({ usTime: '09:00', timeZone: MARKET_TIME });

export type PlannerTimeAnswer = 'update' | 'keep';

// The answer is kept beside the planner config it answers, named after that config's whole file name,
// extension included: a different config, in another folder or beside it under the same stem such as
// planner.conf, is offered on its own, and the engine's data folder, which a licensed-feed purge checks
// for unknown files, holds none of it.
export function plannerTimeAnswerPath(plannerConfigPath: string): string {
  return join(dirname(plannerConfigPath), `${basename(plannerConfigPath)}.time-update.json`);
}

// Only a schedule equal to the old shipped one in every field is offered the update: one changed by hand
// is the person's own and is left alone.
const holdsOldSchedule = (planner: Record<string, any>) => {
  const schedule = planner.schedule as Record<string, unknown> | undefined;
  return schedule !== undefined && Object.keys(schedule).length === Object.keys(OLD_PLANNER_SCHEDULE).length
    && Object.entries(OLD_PLANNER_SCHEDULE).every(([key, value]) => schedule[key] === value);
};

// Only a whole answer counts. Anything else at the answer's place, such as another planner config given that
// name or a file that cannot be read, holds none, so the offer stands; keepAnswer never writes over it.
function answered(answerPath: string): boolean {
  try {
    const kept = JSON.parse(readFileSync(answerPath, 'utf8')) as { answer?: unknown } | null;
    return kept?.answer === 'update' || kept?.answer === 'keep';
  } catch {
    return false;
  }
}

// The answer is written whole to a file of its own and only then linked in at its place. A link is never made
// over anything already there and never follows a link found there, so a file or link someone else keeps at
// that place is left as it is, and a write that fails or is cut short leaves no answer, so the offer can be
// answered again.
function keepAnswer(answerPath: string, answer: PlannerTimeAnswer): void {
  const written = `${answerPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(written, `${JSON.stringify({ answer, at: new Date().toISOString() })}\n`, { flag: 'wx' });
    linkSync(written, answerPath);
  } finally {
    rmSync(written, { force: true });
  }
}

export function plannerTimeUpdateOffered(plannerConfigPath: string): boolean {
  return !answered(plannerTimeAnswerPath(plannerConfigPath)) && holdsOldSchedule(readJson(plannerConfigPath));
}

// update rewrites usTime and timeZone and nothing else; keep writes nothing to planner.json. Either answer
// is kept, so the offer is not made again. Answers which files changed and the schedule planner.json now
// holds; an update applies when the engine next starts. answerError says why a saved update's answer could
// not be kept.
export function answerPlannerTimeUpdate(plannerConfigPath: string, answer: PlannerTimeAnswer): { changed: string[]; schedule: ScheduleConfig; answerError: string | null } {
  if (answer !== 'update' && answer !== 'keep') throw new RangeError(`The planning time offer takes update or keep, not ${String(answer)}`);
  const answerPath = plannerTimeAnswerPath(plannerConfigPath);
  // The read that is matched against the old schedule is the one an update rewrites, so an edit saved after
  // the offer was shown is refused here rather than overwritten. A write landing between this read and the
  // rename below is not guarded against.
  const planner = readJson(plannerConfigPath);
  if (answered(answerPath) || !holdsOldSchedule(planner)) {
    throw new RangeError('planner.json no longer holds the old 14:00 London US time, or the offer was answered; nothing changed');
  }
  const changed: string[] = [];
  let schedule: ScheduleConfig = { ...OLD_PLANNER_SCHEDULE };
  if (answer === 'update') {
    const next = { ...planner, schedule: { ...planner.schedule, ...PLANNER_TIME_UPDATE } };
    schedule = parsePlannerConfig(next).schedule;
    replaceFile(plannerConfigPath, `${JSON.stringify(next, null, 2)}\n`);
    changed.push(plannerConfigPath);
  }
  // Written after planner.json. An update whose answer cannot be kept is still saved, and is answered as
  // saved with the error, so the person is still asked to restart the engine onto it; it is not offered
  // again anyway, since the schedule no longer matches. A keep whose answer cannot be kept changed nothing
  // and fails, so the offer stands.
  try {
    keepAnswer(answerPath, answer);
  } catch (error) {
    if (answer === 'keep') throw error;
    return { changed, schedule, answerError: error instanceof Error ? error.message : String(error) };
  }
  return { changed, schedule, answerError: null };
}
