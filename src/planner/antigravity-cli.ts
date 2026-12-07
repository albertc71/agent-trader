// The Antigravity subscription route: runs the installed Antigravity CLI (agy -p) once per agent
// call as a read-only subagent. Antigravity's terms allow "calling it as a tool or subagent from
// another harness" and forbid using it as "a raw model proxy for an external agent loop or
// inference backend", so the call is a task, not a bare prompt: the role brief and the request are
// files in a fresh workspace, which agy reads in plan mode and answers with JSON matching the
// call's schema. File writes, commands, web access and MCP tools are denied by session-only
// settings, and an answer is refused if any workspace file changed. agy runs with a fresh home
// folder of the call's own (--gemini-dir), never the person's own ~/.gemini: agy loads the rules,
// skills, hooks and MCP servers it finds in its home, so the person's own would otherwise reach
// the call, and the call's conversation would stay in their history. The sign-in is kept by agy
// in the system's credential store, not in that folder. Gemini models only. Never reads, copies
// or stores an Antigravity credential.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { asRecord, count, envWithout, findOnPath, inScratch, runProgram, StartFailure, withDeadline, word } from './cli-process.ts';
import type { CliProgram, CliResult, CliSendSpec, CliState, Finished } from './cli-process.ts';

export class AntigravityCliError extends Error {}

const SCRATCH = 'agent-trader-agy-';
const MODEL_NAME = /^gemini-[a-z0-9.-]{1,40}$/;
const SIGN_IN = 'open agy once and sign in with your Google account, then try again';
const NOT_FOUND = 'Antigravity CLI (agy) was not found on this computer; install it, or route these roles elsewhere';

export const ROLE_FILE = 'ROLE.md';
export const REQUEST_FILE = 'REQUEST.md';

export const AGY_PROMPT = [
  'You are a read-only research subagent for another program.',
  `Read ${ROLE_FILE} and ${REQUEST_FILE} in the current folder: ${ROLE_FILE} gives your role and instructions, and ${REQUEST_FILE} gives the material to work from.`,
  'Then reply with only the JSON object your role asks for.',
  'Use only these two files. Do not search the web, open links, run commands, or create or change any file.',
].join(' ');

// Session-only settings, never saved: plan mode, every tool that is not a read asks for review
// (which headless mode answers no), and deny rules for writes, commands, the web and MCP tools.
export const AGY_SETTINGS = {
  agentMode: 'plan',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  permissions: {
    deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
  },
};

// No Gemini or Google API key reaches agy, so the call runs on the person's own sign-in.
const REMOVED_PREFIXES = ['GEMINI_', 'GOOGLE_', 'AGY_'];
const SWITCHES = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_HIDE_ACCOUNT_INFO: 'true' };

export function agyEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...envWithout(base, new Set(), REMOVED_PREFIXES), ...SWITCHES };
}

export function installedAntigravity(env: NodeJS.ProcessEnv = process.env): CliProgram | null {
  const found = findOnPath(env, process.platform === 'win32' ? 'agy.exe' : 'agy');
  return found ? { command: [found], env } : null;
}

// agy names a model and its effort in one id, such as gemini-4-neon-high.
export function agyModelId(spec: Pick<CliSendSpec, 'model' | 'effort'>): string {
  return `${spec.model}-${spec.effort}`;
}

export function agyArgs(spec: Pick<CliSendSpec, 'model' | 'effort' | 'timeoutMs'>, files: { home: string; schema: string; settings: string }): string[] {
  // agy's own limit ends the turn a little before this route's, so it stops cleanly and says why.
  const seconds = Math.max(10, Math.floor(spec.timeoutMs / 1000) - 5);
  return [
    '--gemini-dir', files.home,
    '--print', AGY_PROMPT,
    '--mode', 'plan',
    '--output-format', 'json',
    '--json-schema', files.schema,
    '--model', agyModelId(spec),
    '--settings', files.settings,
    '--disable-slash-commands',
    '--print-timeout', `${seconds}s`,
  ];
}

// Running agy, even for --help, starts its language server and contacts Google, so the status
// check only looks for the program and reads installed, never ready.
export async function antigravityState(program: CliProgram | null | undefined): Promise<CliState> {
  if (!program) return { state: 'off', note: NOT_FOUND };
  return { state: 'installed', note: 'Planner runs agy once per agent, one at a time, as a read-only subagent on its Antigravity sign-in; that sign-in is not checked until the first agy call' };
}

function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.set(path.relative(dir, full), createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(dir);
  return files;
}

function sameFiles(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([name, digest]) => b.get(name) === digest);
}

function readResult(run: Finished, spec: CliSendSpec): CliResult {
  if (run.tooLong) throw new AntigravityCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  let result: Record<string, unknown> | null = null;
  try {
    result = asRecord(JSON.parse(run.stdout.trim()));
  } catch {
    result = null;
  }
  const failed = !result || result.error !== undefined || result.structured_output === undefined;
  if (failed) {
    const said = `${JSON.stringify(result?.error ?? '')}\n${run.stderr}`;
    if (/authentication required|not logged in|sign in/i.test(said)) throw new AntigravityCliError(`Antigravity is not signed in; ${SIGN_IN}`);
    if (/RESOURCE_EXHAUSTED|quota|rate limit|429/i.test(said)) throw new AntigravityCliError("Antigravity says the plan's usage limit is reached");
    if (/print_timeout|DEADLINE_EXCEEDED/.test(said)) throw new AntigravityCliError(`Antigravity did not finish within ${Math.round(spec.timeoutMs / 1000)} seconds`);
    throw new AntigravityCliError(`Antigravity stopped without an answer (exit code ${run.code}${word(result?.status) ? `, status ${word(result?.status)}` : ''})`);
  }
  if (run.code !== 0) throw new AntigravityCliError(`Antigravity stopped with exit code ${run.code}`);
  const text = JSON.stringify(result!.structured_output);
  if (Buffer.byteLength(text, 'utf8') > spec.maxOutputBytes) throw new AntigravityCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  const usage = asRecord(result!.usage);
  return {
    // agy's JSON result names no model; it is the Gemini model the call asked for.
    model: spec.model,
    text,
    usage: {
      inputTokens: count(usage, 'input_tokens'),
      // agy counts thinking tokens inside output_tokens.
      outputTokens: count(usage, 'output_tokens'),
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: count(usage, 'cache_read_tokens'),
    },
  };
}

export async function sendWithAntigravityCli(program: CliProgram, spec: CliSendSpec): Promise<CliResult> {
  if (!MODEL_NAME.test(spec.model)) throw new AntigravityCliError(`The Antigravity route takes Gemini models only, not ${spec.model}`);
  try {
    return await withDeadline(spec.timeoutMs, spec.signal, () => new AntigravityCliError(`Antigravity timed out after ${Math.round(spec.timeoutMs / 1000)} seconds`), async (limits) => {
      return inScratch(SCRATCH, async (dir) => {
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir);
        fs.writeFileSync(path.join(workDir, ROLE_FILE), spec.system);
        fs.writeFileSync(path.join(workDir, REQUEST_FILE), spec.request);
        // The home sits beside the workspace, not in it, so agy's own files there are not workspace changes.
        const files = { home: path.join(dir, 'antigravity'), schema: path.join(dir, 'schema.json'), settings: path.join(dir, 'settings.json') };
        fs.mkdirSync(files.home, { mode: 0o700 });
        fs.writeFileSync(files.schema, JSON.stringify(spec.outputSchema));
        fs.writeFileSync(files.settings, JSON.stringify(AGY_SETTINGS));
        const before = snapshot(workDir);
        const finished = await runProgram(program, agyArgs(spec, files), {
          cwd: workDir,
          env: agyEnv(program.env),
          stdin: '',
          signal: limits,
          stdoutLimit: spec.maxOutputBytes * 6 + 256 * 1024,
          stderrLimit: 64 * 1024,
          cancelled: () => new AntigravityCliError('Antigravity call cancelled'),
        });
        if (!sameFiles(before, snapshot(workDir))) throw new AntigravityCliError('Antigravity changed its workspace, which a read-only subagent must not');
        return readResult(finished, spec);
      });
    });
  } catch (error) {
    if (error instanceof StartFailure) throw new AntigravityCliError(error.notFound ? NOT_FOUND : `Antigravity did not start (${error.code})`);
    throw error;
  }
}
