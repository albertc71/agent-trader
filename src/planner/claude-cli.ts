// The Claude subscription route: runs the installed claude CLI once per agent call with tools off,
// no setting sources, no tool servers, no saved session, and no auto memory, isolating it from any
// API-key or cloud-provider environment. Never reads, copies, or stores a Claude credential; auth status is asked of claude.
import { assertNoSaxoDataForModel } from '../broker/model-fence.ts';
import { answeringModel, asRecord, count, inScratch, missingFlags, runProgram, StartFailure, word } from './cli-process.ts';
import type { CliProgram, CliResult, Finished } from './cli-process.ts';

export type ClaudeProgram = CliProgram;
export type ClaudeCliResult = CliResult;

export interface ClaudeCliState {
  state: 'ready' | 'off';
  account: string | null;
  note: string;
}

export interface ClaudeCliSendSpec {
  system: string;
  request: string;
  model: string;
  maxOutputBytes: number;
  outputSchema?: Record<string, unknown>;
  // Omitted or 'none' leaves the effort to Claude Code's own default.
  effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh';
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class ClaudeCliError extends Error {}

const SEND_FLAGS = [
  '--print',
  '--output-format',
  '--tools',
  '--setting-sources',
  '--strict-mcp-config',
  '--no-session-persistence',
  '--system-prompt',
  '--model',
];
const CHECK_TIMEOUT_MS = 30_000;
const CHECK_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_SEND_TIMEOUT_MS = 120_000;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

const SIGN_IN = 'open Claude Code and sign in there with your Claude account (/login), then try again';
const NOT_FOUND = 'Claude Code was not found on this computer; install it, or switch planner mode';
const SCRATCH = 'agent-trader-claude-';

// Only the variables a Windows, macOS or Linux process needs to start, find its own sign-in and reach
// the network are passed on. Anything else - API keys, cloud-provider switches, OAuth tokens, an
// enclosing Claude Code session's variables, or one a later Claude Code release adds - could divert
// claude away from the person's own claude.ai subscription, so it is left out by default.
const KEPT = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'USER', 'USERNAME', 'USERDOMAIN', 'LOGNAME', 'SHELL',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
  'TEMP', 'TMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'COMPUTERNAME', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CLAUDE_CONFIG_DIR',
]);

export function claudeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (KEPT.has(name.toUpperCase())) env[name] = value;
  }
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  return env;
}

export function installedClaude(env: NodeJS.ProcessEnv = process.env, configDir?: string): ClaudeProgram {
  if (!configDir) return { command: ['claude'], env };
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'CLAUDE_CONFIG_DIR'));
  return { command: ['claude'], env: { ...kept, CLAUDE_CONFIG_DIR: configDir } };
}

export function claudeArgs(system: string, model: string, outputSchema?: Record<string, unknown>, effort?: ClaudeCliSendSpec['effort']): string[] {
  const args = [
    '-p',
    '--output-format', 'json',
    '--tools', '',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--model', model,
    '--system-prompt', system,
  ];
  if (outputSchema) args.push('--json-schema', JSON.stringify(outputSchema));
  if (effort && effort !== 'none') args.push('--effort', effort);
  return args;
}

function run(program: ClaudeProgram, args: string[], options: { cwd: string; stdin: string; signal: AbortSignal; stdoutLimit: number }): Promise<Finished> {
  return runProgram(program, args, { ...options, env: claudeEnv(program.env), cancelled: () => new ClaudeCliError('Claude call cancelled') });
}

export async function claudeState(program: ClaudeProgram | null | undefined, signal?: AbortSignal): Promise<ClaudeCliState> {
  const off = (note: string): ClaudeCliState => ({ state: 'off', account: null, note });
  if (!program) return off(NOT_FOUND);
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new ClaudeCliError(`Claude Code did not answer within ${CHECK_TIMEOUT_MS / 1000} seconds`)), CHECK_TIMEOUT_MS);
  const limits = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  try {
    return await inScratch(SCRATCH, async (cwd) => {
      const help = await run(program, ['--help'], { cwd, stdin: '', signal: limits, stdoutLimit: CHECK_OUTPUT_BYTES });
      if (help.code !== 0) return off(`Claude Code did not start (exit code ${help.code})`);
      const missing = missingFlags(help.stdout, SEND_FLAGS);
      if (missing.length > 0) return off(`this Claude Code has no ${missing.join(', ')}, which tools-off planning needs; update Claude Code`);
      const status = await run(program, ['--setting-sources', '', '--strict-mcp-config', 'auth', 'status', '--json'], { cwd, stdin: '', signal: limits, stdoutLimit: CHECK_OUTPUT_BYTES });
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = asRecord(JSON.parse(status.stdout));
      } catch {
        parsed = null;
      }
      if (parsed?.loggedIn === false) return off(`Claude Code is not signed in; ${SIGN_IN}`);
      if (!parsed || status.code !== 0 || parsed.loggedIn !== true) {
        return off(`Claude Code did not say whether it is signed in (exit code ${status.code})`);
      }
      if (parsed.authMethod !== 'claude.ai') {
        return off(`Claude Code is signed in with ${word(parsed.authMethod) ?? 'something'} rather than a Claude plan; ${SIGN_IN}`);
      }
      if (parsed.apiProvider !== 'firstParty') {
        return off(`Claude Code did not name Anthropic as its provider (${word(parsed.apiProvider) ?? 'none named'}); ${SIGN_IN}`);
      }
      return {
        state: 'ready',
        account: typeof parsed.email === 'string' ? parsed.email : 'signed in',
        note: 'Planner runs Claude Code once per agent with tools off on its claude.ai subscription',
      };
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new ClaudeCliError('Claude check cancelled');
    if (timeout.signal.aborted) return off((timeout.signal.reason as Error).message);
    if (error instanceof StartFailure) return off(error.notFound ? NOT_FOUND : `Claude Code did not start (${error.code})`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readResult(run: Finished, spec: ClaudeCliSendSpec): ClaudeCliResult {
  if (run.tooLong) throw new ClaudeCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  let result: Record<string, unknown> | null = null;
  try {
    const value = asRecord(JSON.parse(run.stdout.trim()));
    if (value?.type === 'result') result = value;
  } catch {
    result = null;
  }
  if (!result) throw new ClaudeCliError(`Claude Code stopped without an answer (exit code ${run.code})`);
  if (result.is_error === true || result.subtype !== 'success') {
    const apiError = word(result.api_error);
    if (apiError === 'no_credential' || apiError === 'authentication_failed') {
      throw new ClaudeCliError(`Claude Code is not signed in; ${SIGN_IN}`);
    }
    if (result.api_error_status === 429 || apiError === 'rate_limit_error') {
      throw new ClaudeCliError("Claude says the plan's usage limit is reached");
    }
    const subtype = result.subtype === 'success' ? undefined : word(result.subtype);
    const status = typeof result.api_error_status === 'number' ? `status ${result.api_error_status}` : undefined;
    throw new ClaudeCliError(`Claude Code stopped with an error: ${apiError ?? subtype ?? word(result.terminal_reason) ?? status ?? 'unknown'}`);
  }
  if (run.code !== 0) throw new ClaudeCliError(`Claude Code stopped with exit code ${run.code}`);
  if (result.stop_reason === 'max_tokens') throw new ClaudeCliError("the reply was cut off at Claude's output limit");
  // With --json-schema, claude -p may return the validated object in structured_output with empty result text.
  const text = result.structured_output !== undefined
    ? JSON.stringify(result.structured_output)
    : (typeof result.result === 'string' ? result.result : '');
  if (!text) throw new ClaudeCliError('Claude Code stopped without an answer');
  if (Buffer.byteLength(text, 'utf8') > spec.maxOutputBytes) {
    throw new ClaudeCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  }
  const rawUsage = asRecord(result.usage);
  return {
    model: answeringModel(result.modelUsage) ?? spec.model,
    text,
    usage: {
      inputTokens: count(rawUsage, 'input_tokens'),
      outputTokens: count(rawUsage, 'output_tokens'),
      cacheCreationInputTokens: count(rawUsage, 'cache_creation_input_tokens'),
      cacheReadInputTokens: count(rawUsage, 'cache_read_input_tokens'),
    },
  };
}

export async function sendWithClaudeCli(program: ClaudeProgram, spec: ClaudeCliSendSpec): Promise<ClaudeCliResult> {
  assertNoSaxoDataForModel(spec, 'Claude CLI request');
  if (!MODEL_NAME.test(spec.model)) throw new ClaudeCliError(`Invalid Claude model name: ${spec.model}`);
  spec.signal?.throwIfAborted();
  const timeoutMs = spec.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new ClaudeCliError(`Claude Code timed out after ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
  const limits = spec.signal ? AbortSignal.any([spec.signal, timeout.signal]) : timeout.signal;
  const stdoutLimit = spec.maxOutputBytes * 6 + 256 * 1024;
  try {
    const finished = await inScratch(SCRATCH, cwd => run(program, claudeArgs(spec.system, spec.model, spec.outputSchema, spec.effort), {
      cwd,
      stdin: spec.request,
      signal: limits,
      stdoutLimit,
    }));
    return readResult(finished, spec);
  } catch (error) {
    if (error instanceof StartFailure) {
      throw new ClaudeCliError(error.notFound ? NOT_FOUND : `Claude Code did not start (${error.code})`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
