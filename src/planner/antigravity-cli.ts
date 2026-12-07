// The Antigravity subscription route: runs the installed Antigravity CLI once per agent call as a
// read-only subagent, through agy acp, the Agent Client Protocol mode agy offers other programs.
// Antigravity's terms allow "calling it as a tool or subagent from another harness" and forbid
// using it as "a raw model proxy for an external agent loop or inference backend", so the call is
// a task, not a bare prompt: the role brief and the request are files in a fresh workspace, which
// agy reads in plan mode and answers with a JSON object. agy runs with a fresh home folder of the
// call's own (--gemini-dir, which agy acp takes and print mode refuses), never the person's own
// ~/.gemini: agy loads the rules, skills, hooks and MCP servers it finds in its home, so the
// person's own would otherwise reach the call, and the call's conversation would stay in their
// history. That home holds the call's settings: plan mode, review before any write, command, web
// or MCP tool, and deny rules for each. Every permission question agy still asks is answered no,
// an answer is refused if agy reports any tool other than a read, a search or thinking as run, and
// it is refused if any workspace file changed. The sign-in is kept by agy in the
// system's credential store, not in the home folder. Gemini models only. Never reads, copies or
// stores an Antigravity credential.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ACP_AUTH_REQUIRED, AcpConnection, AcpError, AcpStopped } from './acp-connection.ts';
import { asRecord, count, envWithout, findOnPath, inScratch, withDeadline, word } from './cli-process.ts';
import type { CliProgram, CliResult, CliSendSpec, CliState } from './cli-process.ts';
import { extractJsonObject } from './schema.ts';

export class AntigravityCliError extends Error {}

const SCRATCH = 'agent-trader-agy-';
const MODEL_NAME = /^gemini-[a-z0-9.-]{1,40}$/;
const SIGN_IN = 'open agy once and sign in with your Google account, then try again';
const NOT_FOUND = 'Antigravity CLI (agy) was not found on this computer; install it, or route these roles elsewhere';
// The Agent Client Protocol version the route speaks.
const ACP_PROTOCOL_VERSION = 1;
// How long agy may take to end a cancelled turn before its process tree is stopped.
const CANCEL_GRACE_MS = 5_000;
const CLOSE_GRACE_MS = 2_000;

export const ROLE_FILE = 'ROLE.md';
export const REQUEST_FILE = 'REQUEST.md';

// agy acp has no system prompt or output schema field, so the task and the schema go in the prompt.
export function agyPrompt(schema: Record<string, unknown>): string {
  return [
    'You are a read-only research subagent for another program.',
    `Read ${ROLE_FILE} and ${REQUEST_FILE} in the current folder: ${ROLE_FILE} gives your role and instructions, and ${REQUEST_FILE} gives the material to work from.`,
    `Then reply with only the JSON object your role asks for, matching this JSON Schema: ${JSON.stringify(schema)}`,
    'Use only these two files. Do not search the web, open links, run commands, or create or change any file.',
  ].join(' ');
}

// The call's settings, written as settings.json in its own home folder, where agy reads its CLI
// settings: plan mode, every tool that is not a read asks for review (which the route answers
// no), and deny rules for writes, commands, the web and MCP tools, which agy applies in every mode.
export const AGY_SETTINGS = {
  agentMode: 'plan',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  permissions: {
    deny: ['write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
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

// Running agy, even for --help, starts its language server and contacts Google, so the status
// check only looks for the program and reads installed, never ready.
export async function antigravityState(program: CliProgram | null | undefined): Promise<CliState> {
  if (!program) return { state: 'off', note: NOT_FOUND };
  return { state: 'installed', note: 'Planner runs agy once per agent, one at a time, as a read-only subagent on its Antigravity sign-in; that sign-in is not checked until the first agy call' };
}

type PermissionAnswer = { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } };

// The answer to every permission question agy asks: a reject option, the one-off kind first so no
// rule is remembered, else cancelled. Never an allow option, whatever the question offers.
export function permissionAnswer(params: unknown): PermissionAnswer {
  const options = asRecord(params)?.options;
  const offered = Array.isArray(options) ? options.map(asRecord).filter(option => option !== null) : [];
  const no = offered.find(option => option.kind === 'reject_once') ?? offered.find(option => option.kind === 'reject_always');
  return no && typeof no.optionId === 'string' ? { outcome: { outcome: 'selected', optionId: no.optionId } } : { outcome: { outcome: 'cancelled' } };
}

// The protocol's tool kinds a read-only subagent may run on its two files. Every other kind, and a
// tool with no kind, which the protocol counts as other, is refused.
export const ALLOWED_TOOL_KINDS: ReadonlySet<string> = new Set(['read', 'search', 'think']);

// The kind of the first tool outside ALLOWED_TOOL_KINDS that agy reports as completed in a turn's
// updates, or null. A call names its kind when it starts; a later update may carry only its status.
export function forbiddenRun(updates: readonly unknown[]): string | null {
  const kinds = new Map<string, string>();
  for (const value of updates) {
    const update = asRecord(value);
    if (!update || (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')) continue;
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (typeof update.kind === 'string') kinds.set(id, update.kind);
    const kind = kinds.get(id) ?? 'other';
    if (update.status === 'completed' && !ALLOWED_TOOL_KINDS.has(kind)) return kind;
  }
  return null;
}

interface Select {
  id: string;
  category?: string;
  current?: string;
  values: { id: string; name: string }[];
}

// A session's configOptions selectors, their grouped values flattened.
function selectors(answer: unknown): Select[] {
  const options = asRecord(answer)?.configOptions;
  if (!Array.isArray(options)) return [];
  const out: Select[] = [];
  for (const raw of options) {
    const option = asRecord(raw);
    if (!option || typeof option.id !== 'string' || (option.type !== undefined && option.type !== 'select')) continue;
    const values: Select['values'] = [];
    const visit = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items.map(asRecord)) {
        if (!item) continue;
        if (typeof item.value === 'string') values.push({ id: item.value, name: typeof item.name === 'string' ? item.name : item.value });
        else visit(item.options);
      }
    };
    visit(option.options);
    out.push({ id: option.id, values, ...(typeof option.category === 'string' ? { category: option.category } : {}), ...(typeof option.currentValue === 'string' ? { current: option.currentValue } : {}) });
  }
  return out;
}

const modelSelector = (answer: unknown) => selectors(answer).find(option => option.category === 'model' || option.id === 'model');
const thinkingSelector = (answer: unknown) => selectors(answer).find(option => option.category === 'thought_level');

// The models a session offers: its model selector, or on a program that sends none, its models list.
function offeredModels(answer: unknown): { configId?: string; current?: string; ids: string[] } {
  const selector = modelSelector(answer);
  if (selector) return { configId: selector.id, ids: selector.values.map(value => value.id), ...(selector.current ? { current: selector.current } : {}) };
  const models = asRecord(asRecord(answer)?.models);
  const listed = Array.isArray(models?.availableModels) ? models.availableModels.map(asRecord) : [];
  return {
    ids: listed.flatMap(model => (typeof model?.modelId === 'string' ? [model.modelId] : [])),
    ...(typeof models?.currentModelId === 'string' ? { current: models.currentModelId } : {}),
  };
}

// agy acp's thought_level values are low, medium, high and xhigh, named Low, Medium, High and Extra.
// A model offers only some of them, gemini-4-carbon none above high.
const EFFORT_WORDS: Record<CliSendSpec['effort'], readonly string[]> = { low: ['low'], medium: ['medium'], high: ['high'], xhigh: ['xhigh'] };
const bare = (text: string) => text.toLowerCase().replace(/[^a-z]/g, '');

function thinkingValue(selector: Select, effort: CliSendSpec['effort']): string | undefined {
  return selector.values.find(value => EFFORT_WORDS[effort].includes(bare(value.id)) || EFFORT_WORDS[effort].includes(bare(value.name)))?.id;
}

// The id of a plan mode the session offers, when it offers one.
function planMode(answer: unknown): { id: string; current: boolean } | null {
  const modes = asRecord(asRecord(answer)?.modes);
  const available = Array.isArray(modes?.availableModes) ? modes.availableModes.map(asRecord) : [];
  const plan = available.find(mode => typeof mode?.id === 'string' && (/plan/i.test(mode.id) || (typeof mode.name === 'string' && /plan/i.test(mode.name))));
  return plan ? { id: plan.id as string, current: modes?.currentModeId === plan.id } : null;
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

const textOf = (content: unknown) => {
  const block = asRecord(content);
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
};

function readAnswer(answer: unknown, said: { text: string; tooLong: boolean; updates: unknown[] }, spec: CliSendSpec): CliResult {
  const stop = asRecord(answer)?.stopReason;
  const ran = forbiddenRun(said.updates);
  if (ran) throw new AntigravityCliError(`Antigravity ran a tool of kind ${word(ran) ?? 'unknown'}, which planner calls must not`);
  // The one typed failure agy sends, which existing ACP clients of agy read as a spent plan.
  if (stop === 'refusal') throw new AntigravityCliError("Antigravity refused the turn, which it does when the plan's usage limit is reached");
  if (stop === 'max_tokens') throw new AntigravityCliError("the reply was cut off at Antigravity's output limit");
  if (stop !== 'end_turn') throw new AntigravityCliError(`Antigravity stopped without an answer (${word(stop) ?? 'no stop reason'})`);
  if (said.tooLong) throw new AntigravityCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  let parsed: unknown;
  try {
    parsed = extractJsonObject(said.text);
  } catch {
    parsed = null;
  }
  if (!asRecord(parsed)) throw new AntigravityCliError('Antigravity answered without a JSON object');
  const text = JSON.stringify(parsed);
  if (Buffer.byteLength(text, 'utf8') > spec.maxOutputBytes) throw new AntigravityCliError(`the reply is over ${spec.maxOutputBytes} bytes`);
  const usage = asRecord(asRecord(answer)?.usage);
  return {
    // The model the session confirmed before the prompt went out.
    model: spec.model,
    text,
    usage: {
      inputTokens: count(usage, 'inputTokens'),
      outputTokens: count(usage, 'outputTokens'),
      cacheCreationInputTokens: count(usage, 'cachedWriteTokens'),
      cacheReadInputTokens: count(usage, 'cachedReadTokens'),
    },
  };
}

async function runTurn(program: CliProgram, spec: CliSendSpec, workDir: string, home: string, limits: AbortSignal): Promise<CliResult> {
  let sessionId: string | null = null;
  let currentModel: string | undefined;
  const said = { text: '', tooLong: false, updates: [] as unknown[] };
  const acp = new AcpConnection(program, ['acp', '--gemini-dir', home], { cwd: workDir, env: agyEnv(program.env) }, (method, params) => {
    if (method === 'session/request_permission') return permissionAnswer(params);
    throw new AcpError(-32601, `the planner does not answer ${method}`);
  });
  acp.onNotification((method, params) => {
    const note = asRecord(params);
    if (method !== 'session/update' || !sessionId || note?.sessionId !== sessionId) return;
    const update = asRecord(note.update);
    if (!update) return;
    if (update.sessionUpdate === 'config_option_update') currentModel = modelSelector(update)?.current ?? currentModel;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') said.updates.push(update);
    if (update.sessionUpdate === 'agent_message_chunk' && !said.tooLong) {
      said.text += textOf(update.content);
      if (Buffer.byteLength(said.text, 'utf8') > spec.maxOutputBytes * 4) said.tooLong = true;
    }
  });
  const ask = async (method: string, params: unknown): Promise<unknown> => {
    try {
      return await acp.request(method, params);
    } catch (error) {
      if (error instanceof AcpError && error.code !== ACP_AUTH_REQUIRED) throw new AntigravityCliError(`Antigravity refused the planner's ${method} request (code ${error.code})`);
      throw error;
    }
  };
  const onAbort = () => {
    if (sessionId) acp.notify('session/cancel', { sessionId });
    setTimeout(() => void acp.close(CLOSE_GRACE_MS), CANCEL_GRACE_MS).unref();
  };
  limits.addEventListener('abort', onAbort, { once: true });
  try {
    await ask('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agent-trader', title: 'agent-trader planner', version: '1' },
    });
    const opened = await ask('session/new', { cwd: workDir, mcpServers: [] });
    const id = asRecord(opened)?.sessionId;
    if (typeof id !== 'string' || !id) throw new AntigravityCliError('Antigravity opened no session');
    sessionId = id;

    const models = offeredModels(opened);
    currentModel = models.current;
    if (!models.ids.includes(spec.model) && currentModel !== spec.model) throw new AntigravityCliError(`Antigravity does not offer ${spec.model} on this sign-in`);
    let latest: unknown = opened;
    if (currentModel !== spec.model) {
      if (models.configId) {
        latest = await ask('session/set_config_option', { sessionId, configId: models.configId, value: spec.model });
        currentModel = modelSelector(latest)?.current ?? currentModel;
      } else {
        // session/set_model answers nothing; its success is the switch.
        await ask('session/set_model', { sessionId, modelId: spec.model });
        currentModel = spec.model;
      }
    }
    if (currentModel !== spec.model) throw new AntigravityCliError(`Antigravity did not confirm the switch to ${spec.model}`);

    const thinking = thinkingSelector(latest) ?? thinkingSelector(opened);
    const level = thinking && thinkingValue(thinking, spec.effort);
    if (!thinking || !level) throw new AntigravityCliError(`Antigravity does not offer ${spec.effort} thinking for ${spec.model}`);
    // A model switch can reset the level, and its answer may not show it, so the level is always set
    // and then read back from the answer, as the model is.
    const set = await ask('session/set_config_option', { sessionId, configId: thinking.id, value: level });
    if (thinkingSelector(set)?.current !== level) throw new AntigravityCliError(`Antigravity did not confirm ${spec.effort} thinking for ${spec.model}`);

    const mode = planMode(opened);
    if (mode && !mode.current) await ask('session/set_mode', { sessionId, modeId: mode.id });

    const answer = await ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: agyPrompt(spec.outputSchema) }] });
    if (limits.aborted) throw limits.reason;
    // Closing the session is good manners; a program that never answers it changes nothing.
    await Promise.race([acp.request('session/close', { sessionId }).catch(() => undefined), new Promise(resolve => setTimeout(resolve, CLOSE_GRACE_MS).unref())]);
    return readAnswer(answer, said, spec);
  } catch (error) {
    if (limits.aborted) throw limits.reason instanceof Error ? limits.reason : new AntigravityCliError('Antigravity call cancelled');
    if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED) throw new AntigravityCliError(`Antigravity is not signed in; ${SIGN_IN}`);
    if (error instanceof AcpStopped && !error.start) throw new AntigravityCliError(`Antigravity stopped before it answered (exit code ${error.code})`);
    throw error;
  } finally {
    limits.removeEventListener('abort', onAbort);
    await acp.close(CLOSE_GRACE_MS);
  }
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
        // The home sits beside the workspace, not in it, so agy's own files there are not workspace
        // changes. agy keeps its CLI settings in antigravity-cli/settings.json under its home.
        const home = path.join(dir, 'antigravity');
        fs.mkdirSync(path.join(home, 'antigravity-cli'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(home, 'antigravity-cli', 'settings.json'), JSON.stringify(AGY_SETTINGS));
        const before = snapshot(workDir);
        const result = await runTurn(program, spec, workDir, home, limits);
        if (!sameFiles(before, snapshot(workDir))) throw new AntigravityCliError('Antigravity changed its workspace, which a read-only subagent must not');
        return result;
      });
    });
  } catch (error) {
    if (error instanceof AcpStopped && error.start) throw new AntigravityCliError(error.start.notFound ? NOT_FOUND : `Antigravity did not start (${error.start.code})`);
    throw error;
  }
}
