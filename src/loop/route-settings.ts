// Reads and saves the settings the desktop app may change: the planner mode in config/planner.json and
// each role's provider, model and effort in config/llm.json. Risk limits and the AI spend cap live in
// config/risk.json, which nothing here reads or writes. A save is checked with the same loaders npm
// start uses before any file is touched, and each file is replaced whole by a rename.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseLlmConfig } from '../llm/config.ts';
import { EFFORTS, PROVIDERS } from '../llm/models.ts';
import { parsePlannerConfig, PLANNER_MODES } from '../planner/config.ts';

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
