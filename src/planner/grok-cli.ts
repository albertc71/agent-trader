// The grok.com subscription route: runs the installed Grok CLI (grok -p) once per agent call in the
// person's own Grok home, so their sign-in, rules and skills apply. Every built-in tool is removed,
// web search, sub-agents and memory are off, and the MCP servers Grok borrows from Claude Code and
// Cursor are switched off by environment; a Grok MCP server of its own makes the route refuse to
// run. Never reads, copies or stores a Grok credential.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answeringModel, asRecord, count, envWithout, inScratch, missingFlags, runProgram, StartFailure, withDeadline, word } from './cli-process.ts';
import type { CliProgram, CliResult, CliSendSpec, CliState, Finished } from './cli-process.ts';

export class GrokCliError extends Error {}

const SCRATCH = 'agent-trader-grok-';
const CHECK_TIMEOUT_MS = 30_000;
const CHECK_OUTPUT_BYTES = 4 * 1024 * 1024;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SIGN_IN = 'run grok login and sign in with your grok.com account, then try again';
const NOT_FOUND = 'Grok CLI was not found on this computer; install it, or route these roles elsewhere';

const SEND_FLAGS = ['--prompt-file', '--system-prompt-file', '--output-format', '--model', '--reasoning-effort', '--json-schema', '--disallowed-tools', '--disable-web-search', '--no-subagents', '--no-memory', '--permission-mode', '--deny', '--cwd'];

// Every built-in tool Grok 1.0.104 offers, read 7 Dec 2026 from the tools its requests carry.
export const GROK_BUILT_IN_TOOLS = [
  'run_terminal_command',
  'run_terminal_cmd',
  'read_file',
  'search_replace',
  'list_dir',
  'grep',
  'kill_command_or_subagent',
  'kill_task',
  'todo_write',
  'get_command_or_subagent_output',
  'scheduler_create',
  'scheduler_delete',
  'scheduler_list',
  'monitor',
  'search_tool',
  'use_tool',
  'workflow',
  'enter_plan_mode',
  'exit_plan_mode',
  'ask_user_question',
  'send_feedback',
  'image_gen',
  'image_edit',
  'image_to_video',
  'reference_to_video',
  'write',
  'web_search',
  'web_fetch',
  'Agent',
];

// The route owns every GROK_ setting but the home folder, and no xAI key or address reaches Grok,
// so the call runs on the person's own sign-in at xAI's own address.
const REMOVED_PREFIXES = ['XAI_', 'GROK_'];
const KEPT = new Set(['GROK_HOME']);
const SWITCHES = {
  GROK_CLAUDE_MCPS_ENABLED: 'false',
  GROK_CURSOR_MCPS_ENABLED: 'false',
  GROK_MANAGED_MCPS_ENABLED: 'false',
  GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: 'false',
  GROK_DISABLE_AUTOUPDATER: '1',
};

export function grokEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = Object.entries(base).filter(([name]) => KEPT.has(name.toUpperCase()));
  return { ...envWithout(base, new Set(), REMOVED_PREFIXES), ...Object.fromEntries(home), ...SWITCHES };
}

export function installedGrok(env: NodeJS.ProcessEnv = process.env): CliProgram {
  return { command: ['grok'], env };
}

export function grokHome(env: NodeJS.ProcessEnv): string {
  const set = Object.entries(env).find(([name]) => name.toUpperCase() === 'GROK_HOME')?.[1];
  return set || path.join(os.homedir(), '.grok');
}

export function grokArgs(spec: Pick<CliSendSpec, 'model' | 'effort' | 'outputSchema'>, files: { workDir: string; prompt: string; system: string }): string[] {
  return [
    '--prompt-file', files.prompt,
    '--system-prompt-file', files.system,
    '--output-format', 'json',
    '--model', spec.model,
    '--reasoning-effort', spec.effort,
    '--json-schema', JSON.stringify(spec.outputSchema),
    '--disallowed-tools', GROK_BUILT_IN_TOOLS.join(','),
    '--disable-web-search',
    '--no-subagents',
    '--no-memory',
    '--permission-mode', 'dontAsk',
    '--deny', '*',
    '--cwd', files.workDir,
  ];
}

function run(program: CliProgram, args: string[], options: { cwd: string; signal: AbortSignal; stdoutLimit: number }): Promise<Finished> {
  return runProgram(program, args, {
    cwd: options.cwd,
    env: grokEnv(program.env),
    stdin: '',
    signal: options.signal,
    stdoutLimit: options.stdoutLimit,
    stderrLimit: 64 * 1024,
    cancelled: () => new GrokCliError('Grok call cancelled'),
  });
}

// MCP servers grok inspect lists that would still load with the route's switches on.
export function liveMcpServers(inspected: unknown): string[] {
  const servers = asRecord(inspected)?.mcpServers;
  if (!Array.isArray(servers)) return [];
  return servers
    .map(asRecord)
    .filter(server => server && server.disabled !== true && server.compatibilityStatus !== 'disabled')
    .map(server => word(server!.name) ?? 'unnamed');
}

export async function grokState(program: CliProgram | null | undefined, signal?: AbortSignal): Promise<CliState> {
  const off = (note: string): CliState => ({ state: 'off', note });
  if (!program) return off(NOT_FOUND);
  try {
    return await withDeadline(CHECK_TIMEOUT_MS, signal, () => new GrokCliError(`Grok did not answer within ${CHECK_TIMEOUT_MS / 1000} seconds`), limits => inScratch(SCRATCH, async (cwd) => {
      const help = await run(program, ['--help'], { cwd, signal: limits, stdoutLimit: CHECK_OUTPUT_BYTES });
      if (help.code !== 0) return off(`Grok did not start (exit code ${help.code})`);
      const missing = missingFlags(help.stdout, SEND_FLAGS);
      if (missing.length > 0) return off(`this Grok has no ${missing.join(', ')}, which tools-off planning needs; update Grok`);
      // Grok has no sign-in status command; its sign-in file is checked for, never opened.
      if (!fs.existsSync(path.join(grokHome(program.env), 'auth.json'))) return off(`Grok is not signed in; ${SIGN_IN}`);
      const inspect = await run(program, ['inspect', '--json'], { cwd, signal: limits, stdoutLimit: CHECK_OUTPUT_BYTES });
      let inspected: unknown;
      try {
        inspected = JSON.parse(inspect.stdout);
      } catch {
        return off(`Grok did not list the tool servers it would load (exit code ${inspect.code})`);
      }
      const live = liveMcpServers(inspected);
      if (live.length > 0) return off(`Grok would load MCP server ${live.join(', ')} as a tool; remove it from Grok (grok mcp), or route these roles elsewhere`);
      return { state: 'ready', note: 'Planner runs Grok once per agent, one at a time, with tools off on its grok.com subscription' };
    }));
  } catch (error) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new GrokCliError('Grok check cancelled');
    if (error instanceof StartFailure) return off(error.notFound ? NOT_FOUND : `Grok did not start (${error.code})`);
    if (error instanceof GrokCliError) return off(error.message);
    throw error;
  }
}

function readResult(run: Finished, spec: CliSendSpec): CliResult {
  if (run.tooLong) throw new GrokCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  let result: Record<string, unknown> | null = null;
  try {
    const value = asRecord(JSON.parse(run.stdout.trim()));
    if (value?.type === 'result') result = value;
  } catch {
    result = null;
  }
  const said = `${typeof result?.result === 'string' ? result.result : ''}\n${typeof result?.error === 'string' ? result.error : ''}\n${run.stderr}`;
  if (!result || result.is_error === true || result.subtype !== 'success') {
    if (/rate limit|usage limit|quota|429|too many requests/i.test(said)) throw new GrokCliError("Grok says the plan's usage limit is reached");
    if (/401|unauthori[sz]ed|not (?:signed|logged) in|grok login|authenticat/i.test(said)) throw new GrokCliError(`Grok is not signed in; ${SIGN_IN}`);
    if (!result) throw new GrokCliError(`Grok stopped without an answer (exit code ${run.code})`);
    throw new GrokCliError(`Grok stopped with an error: ${word(result.subtype) ?? 'unknown'}`);
  }
  if (run.code !== 0) throw new GrokCliError(`Grok stopped with exit code ${run.code}`);
  if (String(result.stopReason ?? '').replace(/_/g, '').toLowerCase() === 'maxtokens') throw new GrokCliError("the reply was cut off at Grok's output limit");
  // A tool run takes a second model turn for its result, and Grok's num_turns counts every round
  // of the main agent's tool loop, so one turn shows no tool ran, whatever tools a newer Grok adds
  // beyond the deny list. Per-model call counts are no sign of a tool: they include the session
  // title Grok writes with grok-4.6, which shares an entry with the answer on a grok-4.6 route.
  if (typeof result.num_turns !== 'number') throw new GrokCliError('Grok did not say how many model turns it took, so a tool run cannot be ruled out');
  if (result.num_turns !== 1) throw new GrokCliError('Grok took more than one model turn, so a tool may have run, which planner calls must not');
  const answerer = answeringModel(result.modelUsage);
  const structured = result.structured_output ?? result.structuredOutput;
  const text = structured !== undefined ? JSON.stringify(structured) : (typeof result.result === 'string' ? result.result : '');
  if (!text) throw new GrokCliError('Grok stopped without an answer');
  if (Buffer.byteLength(text, 'utf8') > spec.maxOutputBytes) throw new GrokCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  const usage = asRecord(result.usage);
  return {
    model: answerer ?? spec.model,
    text,
    usage: {
      inputTokens: count(usage, 'input_tokens'),
      outputTokens: count(usage, 'output_tokens'),
      cacheCreationInputTokens: count(usage, 'cache_creation_input_tokens'),
      cacheReadInputTokens: count(usage, 'cache_read_input_tokens'),
    },
  };
}

export async function sendWithGrokCli(program: CliProgram, spec: CliSendSpec): Promise<CliResult> {
  if (!MODEL_NAME.test(spec.model)) throw new GrokCliError(`Invalid Grok model name: ${spec.model}`);
  try {
    return await withDeadline(spec.timeoutMs, spec.signal, () => new GrokCliError(`Grok timed out after ${Math.round(spec.timeoutMs / 1000)} seconds`), async (limits) => {
      const finished = await inScratch(SCRATCH, async (dir) => {
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir);
        const files = { workDir, prompt: path.join(dir, 'request.md'), system: path.join(dir, 'system.md') };
        fs.writeFileSync(files.prompt, spec.request);
        fs.writeFileSync(files.system, spec.system);
        return run(program, grokArgs(spec, files), { cwd: workDir, signal: limits, stdoutLimit: spec.maxOutputBytes * 6 + 256 * 1024 });
      });
      return readResult(finished, spec);
    });
  } catch (error) {
    if (error instanceof StartFailure) throw new GrokCliError(error.notFound ? NOT_FOUND : `Grok did not start (${error.code})`);
    throw error;
  }
}
