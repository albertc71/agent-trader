// The ChatGPT subscription route: runs the installed Codex CLI (codex exec) once per agent call in
// the person's own Codex home, so their sign-in, AGENTS.md and skills apply. Their config.toml is
// ignored, since it brings their MCP servers in as tools, and every tool feature is switched off,
// including the ones a model's catalog entry turns on. Never reads, copies or stores a Codex
// credential; sign-in state is asked of codex.
import fs from 'node:fs';
import path from 'node:path';
import { asRecord, count, envWithout, findOnPath, inScratch, missingFlags, runProgram, StartFailure, withDeadline } from './cli-process.ts';
import type { CliProgram, CliResult, CliSendSpec, CliState, Finished } from './cli-process.ts';

export class CodexCliError extends Error {}

const SCRATCH = 'agent-trader-codex-';
const CHECK_TIMEOUT_MS = 30_000;
const CHECK_OUTPUT_BYTES = 8 * 1024 * 1024;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SIGN_IN = 'run codex login and sign in with your ChatGPT account, then try again';
const NOT_FOUND = 'Codex CLI was not found on this computer; install it (npm install -g @openai/codex), or route these roles elsewhere';

const EXEC_FLAGS = ['--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--output-schema', '--sandbox', '--cd', '--model', '--config', '--disable'];

// Features that give the model a tool, read 7 Dec 2026 from Codex 0.174.0's feature list.
export const CODEX_DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'image_generation',
  'multi_agent',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'goals',
  'sleep_tool',
  'in_app_browser',
  'view_image',
  'tool_suggest',
  'remote_plugin',
  'skill_mcp_dependency_install',
  'code_mode_host',
  'code_mode',
];

// Any of these would move the call off the ChatGPT plan, onto an API key or another address.
const REMOVED = new Set(['CODEX_API_KEY']);
const REMOVED_PREFIXES = ['OPENAI_', 'AZURE_OPENAI_'];

export function codexEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return envWithout(base, REMOVED, REMOVED_PREFIXES);
}

// npm installs Codex on Windows as a .cmd shim, which node cannot start without a shell, so its
// JavaScript entry runs on this node instead.
export function installedCodex(env: NodeJS.ProcessEnv = process.env): CliProgram | null {
  if (process.platform !== 'win32') return findOnPath(env, 'codex') ? { command: ['codex'], env } : null;
  const native = findOnPath(env, 'codex.exe');
  if (native) return { command: [native], env };
  const shim = findOnPath(env, 'codex.cmd');
  if (!shim) return null;
  const entry = path.join(path.dirname(shim), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return fs.existsSync(entry) ? { command: [process.execPath, entry], env } : null;
}

// The TOML string -c expects; a JSON string is a valid TOML basic string.
const toml = (value: string) => JSON.stringify(value);

export function codexArgs(spec: Pick<CliSendSpec, 'model' | 'effort'>, files: { workDir: string; schema: string; catalog: string; instructions: string }): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--sandbox', 'read-only',
    '--cd', files.workDir,
    '--output-schema', files.schema,
    '--model', spec.model,
    '--config', `model_reasoning_effort=${toml(spec.effort)}`,
    '--config', 'approval_policy="never"',
    '--config', 'web_search="disabled"',
    '--config', `model_catalog_json=${toml(files.catalog)}`,
    '--config', `model_instructions_file=${toml(files.instructions)}`,
    '--config', 'tools.experimental_request_user_input.enabled=false',
    '--config', 'features.multi_agent_v2.disable_native_tools=true',
    '--config', 'include_permissions_instructions=false',
    '--config', 'include_environment_context=false',
    '--config', 'include_collaboration_mode_instructions=false',
    '--config', 'include_apps_instructions=false',
    ...CODEX_DISABLED_FEATURES.flatMap(feature => ['--disable', feature]),
    '-',
  ];
}

// A model's catalog entry can switch on code mode, web search, apply_patch and sub-agents for it
// whatever the features say, so every entry is sent with those fields removed.
export function toolFreeCatalog(catalog: unknown): { models: Record<string, unknown>[] } {
  const models = asRecord(catalog)?.models;
  if (!Array.isArray(models)) throw new CodexCliError('Codex gave no model catalog');
  return {
    models: models.map((entry) => {
      const { apply_patch_tool_type: _a, web_search_tool_type: _w, tool_mode: _t, multi_agent_version: _m, ...rest } = asRecord(entry) ?? {};
      return { ...rest, experimental_supported_tools: [], supports_search_tool: false };
    }),
  };
}

function run(program: CliProgram, args: string[], options: { cwd: string; stdin: string; signal: AbortSignal; stdoutLimit: number; env?: NodeJS.ProcessEnv }): Promise<Finished> {
  return runProgram(program, args, {
    cwd: options.cwd,
    env: codexEnv(options.env ?? program.env),
    stdin: options.stdin,
    signal: options.signal,
    stdoutLimit: options.stdoutLimit,
    stderrLimit: 64 * 1024,
    cancelled: () => new CodexCliError('Codex call cancelled'),
  });
}

// The catalog Codex ships with, read from an empty Codex home so no sign-in is read and nothing is fetched.
const catalogs = new WeakMap<CliProgram, Promise<{ models: Record<string, unknown>[] }>>();

function shippedCatalog(program: CliProgram, signal: AbortSignal): Promise<{ models: Record<string, unknown>[] }> {
  const known = catalogs.get(program);
  if (known) return known;
  const loading = inScratch(SCRATCH, async (dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const listed = await run(program, ['debug', 'models'], { cwd: dir, stdin: '', signal, stdoutLimit: CHECK_OUTPUT_BYTES, env: { ...program.env, CODEX_HOME: home } });
    if (listed.code !== 0 || listed.tooLong) throw new CodexCliError(`Codex did not list its models (exit code ${listed.code})`);
    try {
      return toolFreeCatalog(JSON.parse(listed.stdout));
    } catch (error) {
      throw error instanceof CodexCliError ? error : new CodexCliError('Codex listed its models in a form this planner cannot read');
    }
  });
  catalogs.set(program, loading);
  loading.catch(() => catalogs.delete(program));
  return loading;
}

export async function codexState(program: CliProgram | null | undefined, signal?: AbortSignal): Promise<CliState> {
  const off = (note: string): CliState => ({ state: 'off', note });
  if (!program) return off(NOT_FOUND);
  try {
    return await withDeadline(CHECK_TIMEOUT_MS, signal, () => new CodexCliError(`Codex did not answer within ${CHECK_TIMEOUT_MS / 1000} seconds`), limits => inScratch(SCRATCH, async (cwd) => {
      const help = await run(program, ['exec', '--help'], { cwd, stdin: '', signal: limits, stdoutLimit: CHECK_OUTPUT_BYTES });
      if (help.code !== 0) return off(`Codex did not start (exit code ${help.code})`);
      const missing = missingFlags(help.stdout, EXEC_FLAGS);
      if (missing.length > 0) return off(`this Codex has no ${missing.join(', ')}, which tools-off planning needs; update Codex`);
      // codex login status names the sign-in kind on stderr; its words are matched, never shown.
      const status = await run(program, ['login', 'status'], { cwd, stdin: '', signal: limits, stdoutLimit: CHECK_OUTPUT_BYTES });
      const said = `${status.stdout}\n${status.stderr}`;
      if (/not logged in/i.test(said)) return off(`Codex is not signed in; ${SIGN_IN}`);
      if (status.code !== 0 || !/logged in using/i.test(said)) return off(`Codex did not say whether it is signed in (exit code ${status.code})`);
      if (!/logged in using chatgpt/i.test(said)) return off(`Codex is signed in with an API key rather than a ChatGPT plan; ${SIGN_IN}`);
      await shippedCatalog(program, limits);
      return { state: 'ready', note: 'Planner runs Codex once per agent, one at a time, with tools off on its ChatGPT subscription' };
    }));
  } catch (error) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new CodexCliError('Codex check cancelled');
    if (error instanceof StartFailure) return off(error.notFound ? NOT_FOUND : `Codex did not start (${error.code})`);
    if (error instanceof CodexCliError) return off(error.message);
    throw error;
  }
}

// Item kinds that are not tool runs: the model's words, its reasoning, and Codex's own error notes.
// Any other item (a command, a file change, an MCP tool, a web search, a to-do list) is a tool run.
const NOT_TOOLS = new Set(['agent_message', 'reasoning', 'error']);

function readEvents(run: Finished, spec: CliSendSpec): CliResult {
  if (run.tooLong) throw new CodexCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  let text: string | null = null;
  let usage: Record<string, unknown> | null = null;
  let completed = false;
  let failure: string | null = null;
  // Codex also reports problems it recovered from, such as a dropped stream it reconnected, as
  // error events, so these only explain a turn that failed or never completed.
  let note = '';
  for (const line of run.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event) continue;
    const item = asRecord(event.item);
    if (item && typeof item.type === 'string' && !NOT_TOOLS.has(item.type)) {
      throw new CodexCliError(`Codex ran a ${item.type.replace(/[^a-z_]/g, '')} item, which planner calls must not`);
    }
    if (event.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') text = item.text;
    if (event.type === 'turn.completed') {
      completed = true;
      usage = asRecord(event.usage);
    }
    if (event.type === 'turn.failed') failure = String(asRecord(event.error)?.message ?? 'the turn failed');
    if (event.type === 'error' && typeof event.message === 'string') note = `${note}\n${event.message}`;
  }
  if (failure !== null || !completed || text === null) {
    const said = `${failure ?? ''}\n${note}\n${run.stderr}`;
    if (/usage limit|rate limit|429|too many requests/i.test(said)) throw new CodexCliError("ChatGPT says the plan's Codex usage limit is reached");
    if (/401|unauthori[sz]ed|not logged in|log ?in again|sign in/i.test(said)) throw new CodexCliError(`Codex is not signed in; ${SIGN_IN}`);
    throw new CodexCliError(`Codex stopped without an answer (exit code ${run.code})`);
  }
  if (run.code !== 0) throw new CodexCliError(`Codex stopped with exit code ${run.code}`);
  if (!text) throw new CodexCliError('Codex stopped without an answer');
  if (Buffer.byteLength(text, 'utf8') > spec.maxOutputBytes) throw new CodexCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  // Codex counts cached prompt tokens inside input_tokens.
  const cached = count(usage, 'cached_input_tokens');
  return {
    // No Codex event names the answering model; it is the one the call asked for.
    model: spec.model,
    text,
    usage: {
      inputTokens: Math.max(0, count(usage, 'input_tokens') - cached),
      outputTokens: count(usage, 'output_tokens'),
      cacheCreationInputTokens: count(usage, 'cache_write_input_tokens'),
      cacheReadInputTokens: cached,
    },
  };
}

export async function sendWithCodexCli(program: CliProgram, spec: CliSendSpec): Promise<CliResult> {
  if (!MODEL_NAME.test(spec.model)) throw new CodexCliError(`Invalid Codex model name: ${spec.model}`);
  try {
    return await withDeadline(spec.timeoutMs, spec.signal, () => new CodexCliError(`Codex timed out after ${Math.round(spec.timeoutMs / 1000)} seconds`), async (limits) => {
      const catalog = await shippedCatalog(program, limits);
      if (!catalog.models.some(entry => entry.slug === spec.model)) throw new CodexCliError(`Codex does not offer ${spec.model}`);
      const finished = await inScratch(SCRATCH, async (dir) => {
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir);
        const files = {
          workDir,
          schema: path.join(dir, 'schema.json'),
          catalog: path.join(dir, 'catalog.json'),
          instructions: path.join(dir, 'instructions.md'),
        };
        fs.writeFileSync(files.schema, JSON.stringify(spec.outputSchema));
        fs.writeFileSync(files.catalog, JSON.stringify(catalog));
        fs.writeFileSync(files.instructions, spec.system);
        return run(program, codexArgs(spec, files), { cwd: workDir, stdin: spec.request, signal: limits, stdoutLimit: spec.maxOutputBytes * 6 + 256 * 1024 });
      });
      return readEvents(finished, spec);
    });
  } catch (error) {
    if (error instanceof StartFailure) throw new CodexCliError(error.notFound ? NOT_FOUND : `Codex did not start (${error.code})`);
    throw error;
  }
}
