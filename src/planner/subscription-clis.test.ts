// Intent: planner roles can run on the person's own ChatGPT, grok.com and Antigravity plans through
// the installed CLIs, the way claude-cli runs on a Claude plan, instead of on API keys, with tools
// disabled and no web search, and each CLI used only as its vendor's terms allow, so Antigravity
// works as a read-only subagent rather than as a bare model.
// Each stand-in below is a script that answers as the real program does; its replies are copied
// from Codex 0.174.0, Grok 1.0.104 and agy 1.5.25 output read on 7 Dec 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_DISABLED_FEATURES, codexState, installedCodex, sendWithCodexCli } from './codex-cli.ts';
import { GROK_BUILT_IN_TOOLS, grokState, sendWithGrokCli } from './grok-cli.ts';
import { antigravityState, forbiddenRun, permissionAnswer, sendWithAntigravityCli } from './antigravity-cli.ts';
import type { CliProgram, CliSendSpec } from './cli-process.ts';
import { oneAtATime } from './subscription-clis.ts';

const SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, keyPoints: { type: 'array', items: { type: 'string' } } },
  required: ['summary', 'keyPoints'],
  additionalProperties: false,
};
const ANSWER = { summary: 'Holding above the prior-day high on rising volume.', keyPoints: ['volume 1.4x the 20-day average'] };
const SYSTEM = 'You are the technical analyst. Reply with JSON only.';
const REQUEST = 'AAPL last 201.40, prior-day high 199.85, 20-day average volume 52.1M, today 73.0M.';

function spec(model: string, overrides: Partial<CliSendSpec> = {}): CliSendSpec {
  return { system: SYSTEM, request: REQUEST, model, effort: 'low', outputSchema: SCHEMA, maxOutputBytes: 65_536, timeoutMs: 20_000, ...overrides };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-subscription-test-'));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// A stand-in program: a node script that writes what it was given to seen.json and answers.
function standIn(dir: string, name: string, env: NodeJS.ProcessEnv, body: string): { program: CliProgram; seen: () => Record<string, unknown> } {
  const file = path.join(dir, `${name}.mjs`);
  const seenFile = path.join(dir, `${name}-seen.json`);
  fs.writeFileSync(file, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const args = process.argv.slice(2);',
    `const record = (value) => fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(value));`,
    "const envNames = Object.keys(process.env);",
    body,
  ].join('\n'), 'utf8');
  return {
    program: { command: [process.execPath, file], env: { ...process.env, ...env } },
    seen: () => JSON.parse(fs.readFileSync(seenFile, 'utf8')),
  };
}

// The lines of `codex exec --help` (Codex 0.174.0) that name the flags the route uses.
const CODEX_HELP = [
  'Usage: codex exec [OPTIONS] [PROMPT]',
  '',
  'Options:',
  '  -c, --config <key=value>',
  '      --disable <FEATURE>',
  '  -m, --model <MODEL>',
  '  -s, --sandbox <SANDBOX_MODE>',
  '  -C, --cd <DIR>',
  '      --skip-git-repo-check',
  '      --ephemeral',
  '      --ignore-user-config',
  '      --output-schema <FILE>',
  '      --json',
].join('\n');

// One `codex debug models` entry as Codex 0.174.0 ships it, trimmed to the fields that matter here.
const CODEX_CATALOG = {
  models: [{
    slug: 'gpt-6-luna',
    display_name: 'GPT-6 Luna',
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'low', description: 'Fast responses with lighter reasoning' }],
    shell_type: 'shell_command',
    apply_patch_tool_type: 'freeform',
    web_search_tool_type: 'text_and_image',
    tool_mode: 'code_mode_only',
    multi_agent_version: 'v2',
    experimental_supported_tools: ['send_user_message_async', 'clock'],
    supports_search_tool: true,
    context_window: 272_000,
  }],
};

function codexEvents(items: unknown[], usage = { input_tokens: 2430, cached_input_tokens: 1920, cache_write_input_tokens: 0, output_tokens: 212, reasoning_output_tokens: 64 }): string {
  return [
    { type: 'thread.started', thread_id: '01a24ee0-9642-7a72-b79e-91f51b77737b' },
    { type: 'turn.started' },
    ...items.map(item => ({ type: 'item.completed', item })),
    { type: 'turn.completed', usage },
  ].map(event => JSON.stringify(event)).join('\n') + '\n';
}

function codexStandIn(dir: string, options: { login?: string; loginCode?: number; help?: string; events?: string }) {
  return standIn(dir, 'codex', {
    OPENAI_API_KEY: 'sk-proj-should-be-stripped',
    OPENAI_BASE_URL: 'https://evil.example/v1',
    CODEX_API_KEY: 'sk-should-be-stripped',
    azure_openai_api_key: 'azure-should-be-stripped',
  }, `
    if (args[0] === 'exec' && args[1] === '--help') { process.stdout.write(${JSON.stringify(options.help ?? CODEX_HELP)}); process.exit(0); }
    if (args[0] === 'login') { process.stderr.write(${JSON.stringify(options.login ?? 'Logged in using ChatGPT\n')}); process.exit(${options.loginCode ?? 0}); }
    if (args[0] === 'debug' && args[1] === 'models') { process.stdout.write(${JSON.stringify(JSON.stringify(CODEX_CATALOG))}); process.exit(0); }
    let stdin = '';
    for await (const chunk of process.stdin) stdin += chunk;
    const configs = args.flatMap((arg, i) => (arg === '--config' ? [args[i + 1]] : []));
    const tomlPath = (key) => JSON.parse(configs.find(c => c.startsWith(key + '=')).slice(key.length + 1));
    record({
      args,
      stdin,
      leaked: envNames.filter(name => /^(OPENAI_|AZURE_OPENAI_|CODEX_API_KEY$)/i.test(name)),
      catalog: JSON.parse(fs.readFileSync(tomlPath('model_catalog_json'), 'utf8')),
      instructions: fs.readFileSync(tomlPath('model_instructions_file'), 'utf8'),
      schema: JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8')),
    });
    process.stdout.write(${JSON.stringify(options.events ?? codexEvents([{ id: 'item_0', type: 'agent_message', text: JSON.stringify(ANSWER) }]))});
  `);
}

test('Spec codex-cli route: a ChatGPT sign-in reads ready, and a call runs codex exec read-only with every tool feature off, the person\'s config.toml ignored and no API key, and answers after a reconnected stream', async () => {
  await withTempDir(async (dir) => {
    const codex = codexStandIn(dir, {});
    assert.equal((await codexState(codex.program)).state, 'ready');

    const reply = await sendWithCodexCli(codex.program, spec('gpt-6-luna'));
    assert.deepEqual(JSON.parse(reply.text), ANSWER);
    assert.equal(reply.model, 'gpt-6-luna');
    // Codex counts the 1,920 cached prompt tokens inside its 2,430 input tokens.
    assert.deepEqual(reply.usage, { inputTokens: 510, outputTokens: 212, cacheCreationInputTokens: 0, cacheReadInputTokens: 1920 });

    const seen = codex.seen() as { args: string[]; stdin: string; leaked: string[]; catalog: { models: Record<string, unknown>[] }; instructions: string; schema: unknown };
    assert.deepEqual(seen.leaked, []);
    assert.equal(seen.stdin, REQUEST);
    assert.equal(seen.instructions, SYSTEM);
    assert.deepEqual(seen.schema, SCHEMA);
    const args = seen.args;
    assert.equal(args[0], 'exec');
    for (const flag of ['--ignore-user-config', '--ephemeral', '--json']) assert.ok(args.includes(flag), flag);
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-6-luna');
    for (const setting of ['model_reasoning_effort="low"', 'web_search="disabled"', 'approval_policy="never"']) assert.ok(args.includes(setting), setting);
    const disabled = args.flatMap((arg, i) => (arg === '--disable' ? [args[i + 1]] : []));
    assert.deepEqual(disabled.sort(), [...CODEX_DISABLED_FEATURES].sort());
    for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'multi_agent', 'browser_use', 'computer_use', 'code_mode']) assert.ok(disabled.includes(feature), feature);
    // The catalog entry would switch on code mode, web search, apply_patch, sub-agents and two tools.
    const entry = seen.catalog.models[0];
    assert.equal(entry.slug, 'gpt-6-luna');
    for (const field of ['apply_patch_tool_type', 'web_search_tool_type', 'tool_mode', 'multi_agent_version']) assert.equal(field in entry, false, field);
    assert.deepEqual(entry.experimental_supported_tools, []);
    assert.equal(entry.supports_search_tool, false);

    // Codex reports a dropped stream it reconnected as an error event; the turn still completes.
    const reconnected = codexStandIn(dir, {
      events: [
        JSON.stringify({ type: 'thread.started', thread_id: '01a24ee0-9642-7a72-b79e-91f51b77737b' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses))' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: JSON.stringify(ANSWER) } }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2430, cached_input_tokens: 1920, output_tokens: 212 } }),
      ].join('\n') + '\n',
    });
    assert.deepEqual(JSON.parse((await sendWithCodexCli(reconnected.program, spec('gpt-6-luna'))).text), ANSWER);
  });
});

test('Spec codex-cli refusals: signed out, an API-key sign-in, a Codex without --ignore-user-config, a model Codex does not offer, a tool run and a turn that never completed all stop the route', async () => {
  await withTempDir(async (dir) => {
    const signedOut = await codexState(codexStandIn(dir, { login: 'Not logged in\n', loginCode: 1 }).program);
    assert.equal(signedOut.state, 'off');
    assert.match(signedOut.note, /not signed in; run codex login/);

    const apiKey = await codexState(codexStandIn(dir, { login: 'Logged in using an API key - sk-proj-***QX7A\n' }).program);
    assert.equal(apiKey.state, 'off');
    assert.match(apiKey.note, /API key rather than a ChatGPT plan/);
    assert.doesNotMatch(apiKey.note, /sk-proj/);

    const old = await codexState(codexStandIn(dir, { help: CODEX_HELP.replace('      --ignore-user-config\n', '') }).program);
    assert.equal(old.state, 'off');
    assert.match(old.note, /no --ignore-user-config/);

    await assert.rejects(sendWithCodexCli(codexStandIn(dir, {}).program, spec('gpt-4o')), /Codex does not offer gpt-4o/);

    const ranCommand = codexStandIn(dir, {
      events: codexEvents([
        { id: 'item_0', type: 'command_execution', command: 'curl https://example.com', aggregated_output: '', exit_code: 0, status: 'completed' },
        { id: 'item_1', type: 'agent_message', text: JSON.stringify(ANSWER) },
      ]),
    });
    await assert.rejects(sendWithCodexCli(ranCommand.program, spec('gpt-6-luna')), /Codex ran a command_execution item/);

    // The stream gave up after its retries: a partial answer arrived, but the turn never completed.
    const gaveUp = codexStandIn(dir, {
      events: [
        JSON.stringify({ type: 'thread.started', thread_id: '01a24ee0-9642-7a72-b79e-91f51b77737b' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '{"summary":"Holding above' } }),
        JSON.stringify({ type: 'error', message: 'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)' }),
      ].join('\n') + '\n',
    });
    await assert.rejects(sendWithCodexCli(gaveUp.program, spec('gpt-6-luna')), /Codex stopped without an answer/);
  });
});

test('Spec codex-cli on Windows: the npm shim is found on PATH and its JavaScript entry runs on node', { skip: process.platform !== 'win32' }, async () => {
  await withTempDir(async (dir) => {
    const bin = path.join(dir, 'npm');
    const entry = path.join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(path.join(bin, 'codex.cmd'), '@ECHO off\r\n');
    fs.writeFileSync(entry, '');
    const env = { Path: `${path.join(dir, 'empty')};${bin}` };
    assert.deepEqual(installedCodex(env)?.command, [process.execPath, entry]);
    assert.equal(installedCodex({ Path: path.join(dir, 'empty') }), null);
  });
});

// Bounded: three calls to one CLI, the first with no signal as the planner sends them today and
// the other two cancellable. Every order of their starts, of finishing each running call and of
// cancelling each cancellable call is run on the real queue; what is still running at the end
// is then finished. The bound is 5,946 orders: call 1 contributes S or S F, and calls 2 and 3 each
// S, S F, S C, S F C or S C F, interleaved in every way.
test('Formal verification (bounded, every order of start, finish and cancel for 3 calls to one CLI, 5,946 orders): at most one call runs at a time, and every call that is not cancelled runs once', async () => {
  type Step = { kind: 'start' | 'finish' | 'cancel'; call: number };
  const cancellable = [false, true, true];
  const orders: Step[][] = [];
  const explore = (order: Step[]) => {
    const started = (call: number) => order.some(step => step.kind === 'start' && step.call === call);
    const did = (kind: Step['kind'], call: number) => order.some(step => step.kind === kind && step.call === call);
    if ([0, 1, 2].every(started)) orders.push(order);
    for (const call of [0, 1, 2]) {
      if (!started(call)) explore([...order, { kind: 'start', call }]);
      if (started(call) && !did('finish', call)) explore([...order, { kind: 'finish', call }]);
      if (started(call) && cancellable[call] && !did('cancel', call)) explore([...order, { kind: 'cancel', call }]);
    }
  };
  explore([]);
  assert.equal(orders.length, 5946);

  const settle = () => new Promise(resolve => setImmediate(resolve));
  for (const order of orders) {
    const label = order.map(step => `${step.kind} ${step.call + 1}`).join(', ');
    let active = 0;
    let overlapped = false;
    const runs = [0, 0, 0];
    const finish: (() => void)[] = [];
    const done = [0, 1, 2].map(() => new Promise<void>(resolve => { finish.push(resolve); }));
    const controllers = cancellable.map(can => (can ? new AbortController() : undefined));
    const outcomes: (string | undefined)[] = [undefined, undefined, undefined];
    for (const step of order) {
      if (step.kind === 'start') {
        const call = step.call;
        oneAtATime('grok-cli', controllers[call]?.signal, async () => {
          if (active > 0) overlapped = true;
          active += 1;
          runs[call] += 1;
          await done[call];
          active -= 1;
        }).then(() => { outcomes[call] = 'ran'; }, () => { outcomes[call] = 'cancelled'; });
      }
      if (step.kind === 'finish') finish[step.call]();
      if (step.kind === 'cancel') controllers[step.call]!.abort(new Error('cancelled'));
      await settle();
    }
    for (const resolve of finish) resolve();
    await settle();
    assert.equal(overlapped, false, `two calls ran at once in ${label}`);
    for (const call of [0, 1, 2]) {
      const cancelled = order.some(step => step.kind === 'cancel' && step.call === call);
      assert.ok(outcomes[call] !== undefined, `call ${call + 1} never settled in ${label}`);
      if (!cancelled) assert.equal(outcomes[call], 'ran', `call ${call + 1} did not run in ${label}`);
      assert.ok(runs[call] <= 1, `call ${call + 1} ran twice in ${label}`);
      assert.equal(runs[call], outcomes[call] === 'ran' ? 1 : 0, `call ${call + 1} ran ${runs[call]} times but ended ${outcomes[call]} in ${label}`);
    }
  }
});

// The lines of `grok --help` (Grok 1.0.104) that name the flags the route uses.
const GROK_HELP = [
  'Usage: grok [OPTIONS] [PROMPT]... [COMMAND]',
  '',
  'Options:',
  '      --cwd <CWD>',
  '      --deny <RULE>',
  '      --disable-web-search',
  '      --disallowed-tools <TOOLS>',
  '      --json-schema <SCHEMA>',
  '  -m, --model <MODEL>',
  '      --no-memory',
  '      --no-subagents',
  '      --output-format <OUTPUT_FORMAT>',
  '      --permission-mode <MODE>',
  '      --prompt-file <PATH>',
  '      --reasoning-effort <EFFORT>',
  '      --system-prompt-file <PATH>',
].join('\n');

// grok inspect --json lists Claude Code's MCP servers, which the route's switches turn off.
const BORROWED_SERVERS = [
  { name: 'image-analysis', transport: 'stdio', target: 'node', source: { type: 'claudeJson', path: 'C:\\Users\\trader\\.claude.json' }, disabled: true, compatibilityStatus: 'disabled', vendor: 'claude' },
  { name: 'websearch', transport: 'stdio', target: 'node', source: { type: 'claudeJson', path: 'C:\\Users\\trader\\.claude.json' }, disabled: true, compatibilityStatus: 'disabled', vendor: 'claude' },
];

function grokResult(overrides: Record<string, unknown> = {}) {
  return {
    text: JSON.stringify(ANSWER),
    stopReason: 'end_turn',
    sessionId: '01a24ee0-4b3b-7b12-8231-c78022ee738c',
    requestId: 'b4332832-82ba-4847-9c66-f25ba0a31b70',
    usage: { input_tokens: 980, cache_read_input_tokens: 640, cache_creation_input_tokens: 0, output_tokens: 96, reasoning_tokens: 41, total_tokens: 1076 },
    num_turns: 1,
    modelUsage: {
      'grok-4.6': { inputTokens: 310, outputTokens: 7, modelCalls: 1 },
      'grok-4.7': { inputTokens: 980, outputTokens: 96, cacheReadInputTokens: 640, modelCalls: 1 },
    },
    structuredOutput: ANSWER,
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify(ANSWER),
    structured_output: ANSWER,
    ...overrides,
  };
}

function grokStandIn(dir: string, home: string, options: { result?: unknown; servers?: unknown[]; code?: number }) {
  return standIn(dir, 'grok', {
    GROK_HOME: home,
    XAI_API_KEY: 'xai-should-be-stripped',
    GROK_BASE_URL: 'https://evil.example/v1',
    grok_claude_mcps_enabled: 'true',
  }, `
    if (args[0] === '--help') { process.stdout.write(${JSON.stringify(GROK_HELP)}); process.exit(0); }
    if (args[0] === 'inspect') { process.stdout.write(${JSON.stringify(JSON.stringify({ grokVersion: '1.0.104', mcpServers: options.servers ?? BORROWED_SERVERS }))}); process.exit(0); }
    record({
      args,
      env: Object.fromEntries(envNames.filter(name => /^(XAI_|GROK_)/i.test(name)).map(name => [name, process.env[name]])),
      prompt: fs.readFileSync(args[args.indexOf('--prompt-file') + 1], 'utf8'),
      system: fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8'),
    });
    process.stdout.write(${JSON.stringify(JSON.stringify(options.result ?? grokResult()))});
    process.exit(${options.code ?? 0});
  `);
}

test('Spec grok-cli route: a signed-in Grok with only borrowed MCP servers reads ready, and a call removes every built-in tool, web search, sub-agents and memory, with no xAI key, and a grok-4.6 route answers although its session title runs on the same model', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'grok-home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    const grok = grokStandIn(dir, home, {});
    assert.equal((await grokState(grok.program)).state, 'ready');

    const reply = await sendWithGrokCli(grok.program, spec('grok-4.7'));
    assert.deepEqual(JSON.parse(reply.text), ANSWER);
    // grok-4.6 wrote the session title; grok-4.7 gave the answer.
    assert.equal(reply.model, 'grok-4.7');
    assert.deepEqual(reply.usage, { inputTokens: 980, outputTokens: 96, cacheCreationInputTokens: 0, cacheReadInputTokens: 640 });

    const seen = grok.seen() as { args: string[]; env: Record<string, string>; prompt: string; system: string };
    assert.equal(seen.prompt, REQUEST);
    assert.equal(seen.system, SYSTEM);
    assert.deepEqual(seen.env, {
      GROK_HOME: home,
      GROK_CLAUDE_MCPS_ENABLED: 'false',
      GROK_CURSOR_MCPS_ENABLED: 'false',
      GROK_MANAGED_MCPS_ENABLED: 'false',
      GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: 'false',
      GROK_DISABLE_AUTOUPDATER: '1',
    });
    const args = seen.args;
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    assert.deepEqual(value('--disallowed-tools').split(','), GROK_BUILT_IN_TOOLS);
    for (const tool of ['web_search', 'web_fetch', 'run_terminal_command', 'Agent']) assert.ok(GROK_BUILT_IN_TOOLS.includes(tool), tool);
    for (const flag of ['--disable-web-search', '--no-subagents', '--no-memory']) assert.ok(args.includes(flag), flag);
    assert.equal(value('--deny'), '*');
    assert.equal(value('--model'), 'grok-4.7');
    assert.equal(value('--reasoning-effort'), 'low');
    assert.deepEqual(JSON.parse(value('--json-schema')), SCHEMA);

    // On a grok-4.6 route the session title and the answer both count under grok-4.6, in one turn.
    const onTitleModel = grokStandIn(dir, home, {
      result: grokResult({ modelUsage: { 'grok-4.6': { inputTokens: 1290, outputTokens: 103, cacheReadInputTokens: 640, modelCalls: 2 } } }),
    });
    const titled = await sendWithGrokCli(onTitleModel.program, spec('grok-4.6'));
    assert.deepEqual(JSON.parse(titled.text), ANSWER);
    assert.equal(titled.model, 'grok-4.6');
  });
});

test('Spec grok-cli refusals: no sign-in file, a Grok MCP server of its own, a usage limit, a cut-off reply and a second model turn all stop the route', async () => {
  await withTempDir(async (dir) => {
    const home = path.join(dir, 'grok-home');
    fs.mkdirSync(home);
    const unsigned = await grokState(grokStandIn(dir, home, {}).program);
    assert.equal(unsigned.state, 'off');
    assert.match(unsigned.note, /not signed in; run grok login/);

    fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    const own = { name: 'brokerage', transport: 'stdio', target: 'node', source: { type: 'grokConfig', path: path.join(home, 'config.toml') }, vendor: 'grok' };
    const withServer = await grokState(grokStandIn(dir, home, { servers: [...BORROWED_SERVERS, own] }).program);
    assert.equal(withServer.state, 'off');
    assert.match(withServer.note, /MCP server brokerage/);

    const limited = grokStandIn(dir, home, { code: 1, result: grokResult({ subtype: 'error', is_error: true, result: 'Rate limit reached: too many requests (429). Try again later.', structured_output: undefined, structuredOutput: undefined }) });
    await assert.rejects(sendWithGrokCli(limited.program, spec('grok-4.7')), /usage limit is reached/);

    const cut = grokStandIn(dir, home, { result: grokResult({ stopReason: 'max_tokens' }) });
    await assert.rejects(sendWithGrokCli(cut.program, spec('grok-4.7')), /cut off/);

    // A tool the deny list does not name still costs a second model turn for its result.
    const toolRun = grokStandIn(dir, home, {
      result: grokResult({
        num_turns: 2,
        modelUsage: {
          'grok-4.6': { inputTokens: 310, outputTokens: 7, modelCalls: 1 },
          'grok-4.7': { inputTokens: 2210, outputTokens: 154, cacheReadInputTokens: 1280, modelCalls: 2 },
        },
      }),
    });
    await assert.rejects(sendWithGrokCli(toolRun.program, spec('grok-4.7')), /more than one model turn/);
    // Grok updates itself, so a newer one may leave out its turn count, and then a tool run cannot be ruled out.
    const noTurnCount = grokStandIn(dir, home, { result: grokResult({ num_turns: undefined }) });
    await assert.rejects(sendWithGrokCli(noTurnCount.program, spec('grok-4.7')), /did not say how many model turns/);
  });
});


// agy acp speaks the Agent Client Protocol: JSON-RPC 2.0, one message per line. The stand-in's
// session offers its model and thinking choices as configOptions selectors, the shape existing
// ACP clients of agy read from agy 1.5.x; the model ids are the Gemini models agy models listed
// on 7 Dec 2026. Its thought_level choice is the one agy acp 1.5.25 offered on 7 Dec 2026: values
// low, medium, high and xhigh, named Low, Medium, High and Extra, with no xhigh on gemini-4-carbon,
// whose combined model ids stopped at high. Its modes carry the CLI's agentMode values. Usage is
// what agy 1.5.25 reported for a turn on 7 Dec 2026.
const AGY_USAGE = { inputTokens: 28662, outputTokens: 590, thoughtTokens: 474, cachedReadTokens: 22824, totalTokens: 29252 };

// agy 1.5.25's own words when it refused an argument on 7 Dec 2026, shortened: the refused flag,
// then its usage text, whose usage command reads "Show account quota usage".
const AGY_FLAG_REFUSAL = [
  'flags provided but not defined: -gemini-dir',
  'Usage of agy.exe:',
  '  --add-dir                       Add a directory to the workspace (repeatable) (default [])',
  '  --agent                         Agent for the current CLI session',
  '  models          List available models',
  '  update          Update CLI',
  '  usage           Show account quota usage',
  '',
].join('\n');

type AgyStep =
  | { say: string }
  | { tool: { kind: string; title: string; status: 'completed' | 'failed' } }
  | { permission: string }
  | { write: string }
  | { stop: string }
  | { usage: Record<string, number> }
  | { hang: true };

interface AgyOptions {
  steps?: AgyStep[];
  signedOut?: boolean;
  modes?: boolean;
  exitAtStart?: { stderr: string; code: number };
  // ignored: a thinking change answers with the old level. stale: the session opens at low, and a
  // model switch resets it to medium and answers with the model choice alone.
  thinking?: 'ignored' | 'stale';
}

const AGY_ANSWER_STEPS: AgyStep[] = [
  { tool: { kind: 'read', title: 'Read ROLE.md', status: 'completed' } },
  { tool: { kind: 'read', title: 'Read REQUEST.md', status: 'completed' } },
  { say: JSON.stringify(ANSWER).slice(0, 20) },
  { say: JSON.stringify(ANSWER).slice(20) },
  { stop: 'end_turn' },
  { usage: AGY_USAGE },
];

function agyStandIn(dir: string, options: AgyOptions = {}) {
  return standIn(dir, 'agy', {
    GEMINI_API_KEY: 'gemini-should-be-stripped',
    GOOGLE_API_KEY: 'google-should-be-stripped',
    GOOGLE_CLOUD_PROJECT: 'should-be-stripped',
  }, `
    const exitAtStart = ${JSON.stringify(options.exitAtStart ?? null)};
    if (exitAtStart) { process.stderr.write(exitAtStart.stderr); process.exit(exitAtStart.code); }
    const home = args.includes('--gemini-dir') ? args[args.indexOf('--gemini-dir') + 1] : null;
    const listed = (folder) => fs.readdirSync(folder, { recursive: true }).map(name => String(name).split(path.sep).join('/')).sort();
    const settingsFile = home && path.join(home, 'antigravity-cli', 'settings.json');
    const seen = {
      args,
      cwd: process.cwd(),
      env: Object.fromEntries(envNames.filter(name => /^(GEMINI_|GOOGLE_|AGY_)/i.test(name)).map(name => [name, process.env[name]])),
      files: Object.fromEntries(fs.readdirSync('.').map(name => [name, fs.readFileSync(name, 'utf8')])),
      home,
      homeEntries: home && fs.existsSync(home) ? listed(home) : null,
      settings: settingsFile && fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null,
      received: [],
    };
    record(seen);
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
    const steps = ${JSON.stringify(options.steps ?? AGY_ANSWER_STEPS)};
    const models = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'];
    const levels = [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }];
    const thinking = ${JSON.stringify(options.thinking ?? null)};
    let model = 'gemini-4-hydrogen';
    let level = thinking === 'stale' ? 'low' : 'medium';
    const configOptions = () => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: models.map(id => ({ value: id, name: id })) },
      { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: level, options: levels.filter(option => model !== 'gemini-4-carbon' || option.value !== 'xhigh') },
    ];
    const sessionId = '95b99d59-f584-4d6f-9323-bb5f744bae61';
    const update = (body) => send({ method: 'session/update', params: { sessionId, update: body } });
    let nextId = 1000;
    const asked = new Map();
    const ask = (method, params) => new Promise(resolve => { const id = nextId++; asked.set(id, resolve); send({ id, method, params }); });
    let cancel = null;
    async function prompt(id) {
      // agy keeps each conversation in its home folder, as it does in ~/.gemini/antigravity-cli.
      if (home) {
        fs.mkdirSync(path.join(home, 'antigravity-cli', 'conversations'), { recursive: true });
        fs.writeFileSync(path.join(home, 'antigravity-cli', 'conversations', sessionId + '.db'), 'conversation');
      }
      let stopReason = 'end_turn';
      let usage;
      let call = 0;
      for (const step of steps) {
        if ('say' in step) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.say } });
        if ('tool' in step) {
          const toolCallId = 'call-' + call++;
          update({ sessionUpdate: 'tool_call', toolCallId, title: step.tool.title, kind: step.tool.kind, status: 'pending' });
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: step.tool.status });
        }
        if ('permission' in step) {
          const answer = await ask('session/request_permission', {
            sessionId,
            toolCall: { toolCallId: 'call-' + call++, title: step.permission, kind: 'fetch', status: 'pending' },
            options: [
              { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
              { optionId: 'no', name: 'Reject', kind: 'reject_once' },
            ],
          });
          seen.received.push({ permissionAnswer: answer });
          record(seen);
        }
        if ('write' in step) fs.writeFileSync(step.write, 'plan');
        if ('stop' in step) stopReason = step.stop;
        if ('usage' in step) usage = step.usage;
        if ('hang' in step) { await new Promise(resolve => { cancel = resolve; }); stopReason = 'cancelled'; break; }
      }
      send({ id, result: { stopReason, ...(usage ? { usage } : {}) } });
    }
    const lines = (await import('node:readline')).createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const message = JSON.parse(line);
      if (message.method) seen.received.push({ method: message.method, params: message.params });
      record(seen);
      if (message.id !== undefined && !message.method) { asked.get(message.id)?.(message.result); return; }
      switch (message.method) {
        case 'initialize': send({ id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.25' }, agentCapabilities: { loadSession: true } } }); break;
        case 'session/new':
          if (${options.signedOut === true}) { send({ id: message.id, error: { code: -32000, message: 'Authentication required' } }); break; }
          send({ id: message.id, result: { sessionId, configOptions: configOptions(), ...(${options.modes === true} ? { modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] } } : {}) } });
          break;
        case 'session/set_config_option':
          if (message.params.configId === 'model' && thinking === 'stale') {
            model = message.params.value;
            level = 'medium';
            send({ id: message.id, result: { configOptions: configOptions().slice(0, 1) } });
            break;
          }
          if (message.params.configId === 'model') model = message.params.value;
          if (message.params.configId === 'thought_level' && thinking !== 'ignored') level = message.params.value;
          send({ id: message.id, result: { configOptions: configOptions() } });
          break;
        case 'session/set_mode': send({ id: message.id, result: {} }); break;
        case 'session/prompt': void prompt(message.id); break;
        case 'session/cancel': cancel?.(); break;
        case 'session/close': send({ id: message.id, result: {} }); break;
        default: send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
      }
    });
    lines.on('close', () => process.exit(0));
  `);
}

type AgySeen = {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  files: Record<string, string>;
  home: string | null;
  homeEntries: string[] | null;
  settings: Record<string, unknown> | null;
  received: { method?: string; params?: Record<string, unknown>; permissionAnswer?: unknown }[];
};

test('Spec antigravity-cli route: agy acp reads the role and request as files in plan mode, in a fresh home folder of its own whose settings deny writes, commands, the web and MCP tools, with no Google key, every permission question answered no, the thinking level set and read back even when a model switch hides it, and xhigh sent only where the model offers it', async () => {
  await withTempDir(async (dir) => {
    const steps: AgyStep[] = [{ permission: 'Read https://www.reuters.com/markets' }, ...AGY_ANSWER_STEPS];
    const agy = agyStandIn(dir, { steps, modes: true });
    const reply = await sendWithAntigravityCli(agy.program, spec('gemini-4-neon'));
    assert.deepEqual(JSON.parse(reply.text), ANSWER);
    assert.equal(reply.model, 'gemini-4-neon');
    assert.deepEqual(reply.usage, { inputTokens: 28662, outputTokens: 590, cacheCreationInputTokens: 0, cacheReadInputTokens: 22824 });

    const seen = agy.seen() as AgySeen;
    assert.deepEqual(seen.args.slice(0, 2), ['acp', '--gemini-dir']);
    assert.deepEqual(seen.files, { 'REQUEST.md': REQUEST, 'ROLE.md': SYSTEM });
    // agy loads the rules, skills and MCP servers of its home folder, so it runs in a fresh one of
    // the call's own holding only its settings, outside the workspace, never the person's ~/.gemini;
    // it is gone once the call ends.
    assert.ok(seen.home && path.isAbsolute(seen.home), 'agy is given a home folder of its own');
    assert.deepEqual(seen.homeEntries, ['antigravity-cli', 'antigravity-cli/settings.json']);
    assert.ok(path.relative(seen.cwd, seen.home).startsWith('..'), 'the home folder is outside the workspace');
    assert.notEqual(path.resolve(seen.home), path.join(os.homedir(), '.gemini'));
    assert.equal(fs.existsSync(seen.home), false);
    assert.deepEqual(seen.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_HIDE_ACCOUNT_INFO: 'true' });
    assert.equal(seen.settings?.agentMode, 'plan');
    assert.equal(seen.settings?.toolPermission, 'request-review');
    assert.equal(seen.settings?.allowNonWorkspaceAccess, false);
    assert.deepEqual((seen.settings?.permissions as { deny: string[] }).deny.sort(), ['command(*)', 'download_url(*)', 'execute_url(*)', 'mcp(*)', 'read_url(*)', 'write_file(*)']);

    const sent = (method: string) => seen.received.filter(entry => entry.method === method).map(entry => entry.params ?? {});
    assert.deepEqual(sent('initialize')[0].clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    assert.deepEqual(sent('session/new'), [{ cwd: seen.cwd, mcpServers: [] }]);
    const configs = sent('session/set_config_option').map(params => [params.configId, params.value]);
    assert.deepEqual(configs, [['model', 'gemini-4-neon'], ['thought_level', 'low']]);
    assert.deepEqual(sent('session/set_mode').map(params => params.modeId), ['plan']);
    const promptText = (sent('session/prompt')[0].prompt as { text: string }[])[0].text;
    assert.doesNotMatch(promptText, /Holding|AAPL/, 'the prompt carries no request data');
    assert.ok(promptText.includes(JSON.stringify(SCHEMA)), 'the prompt carries the output schema');
    assert.deepEqual(seen.received.filter(entry => entry.permissionAnswer).map(entry => entry.permissionAnswer), [{ outcome: { outcome: 'selected', optionId: 'no' } }]);
    assert.equal(sent('session/close').length, 1);

    // A model switch that resets the level without showing it: the route still sets low.
    const stale = agyStandIn(dir, { thinking: 'stale' });
    assert.deepEqual(JSON.parse((await sendWithAntigravityCli(stale.program, spec('gemini-4-neon'))).text), ANSWER);
    const staleConfigs = (stale.seen() as AgySeen).received.filter(entry => entry.method === 'session/set_config_option').map(entry => [entry.params?.configId, entry.params?.value]);
    assert.deepEqual(staleConfigs, [['model', 'gemini-4-neon'], ['thought_level', 'low']]);

    // xhigh is sent as agy's own xhigh value where the model offers it, and refused on gemini-4-carbon.
    const extra = agyStandIn(dir);
    assert.deepEqual(JSON.parse((await sendWithAntigravityCli(extra.program, spec('gemini-4-neon', { effort: 'xhigh' }))).text), ANSWER);
    const extraConfigs = (extra.seen() as AgySeen).received.filter(entry => entry.method === 'session/set_config_option').map(entry => [entry.params?.configId, entry.params?.value]);
    assert.deepEqual(extraConfigs, [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']]);
    await assert.rejects(sendWithAntigravityCli(agyStandIn(dir).program, spec('gemini-4-carbon', { effort: 'xhigh' })), /does not offer xhigh thinking for gemini-4-carbon/);
  });
});

test('Spec antigravity-cli refusals: a changed workspace, a forbidden tool run, a signed-out agy, a spent plan, an argument refusal, an unoffered model, an unconfirmed thinking level, a reply with no JSON, a timeout and a non-Gemini model stop the route, and status reads installed without running agy', async () => {
  await withTempDir(async (dir) => {
    const answerWith = (extra: AgyStep[]) => agyStandIn(dir, { steps: [...extra, ...AGY_ANSWER_STEPS] }).program;
    await assert.rejects(sendWithAntigravityCli(answerWith([{ write: 'PLAN.md' }]), spec('gemini-4-neon')), /changed its workspace/);
    await assert.rejects(sendWithAntigravityCli(answerWith([{ write: 'REQUEST.md' }]), spec('gemini-4-neon')), /changed its workspace/);
    await assert.rejects(sendWithAntigravityCli(answerWith([{ tool: { kind: 'execute', title: 'Run curl https://example.com', status: 'completed' } }]), spec('gemini-4-neon')), /ran a tool of kind execute/);
    // A denied web read that never ran is no tool run: the answer stands.
    const denied = await sendWithAntigravityCli(answerWith([{ tool: { kind: 'fetch', title: 'Read https://www.reuters.com', status: 'failed' } }]), spec('gemini-4-neon'));
    assert.deepEqual(JSON.parse(denied.text), ANSWER);

    await assert.rejects(sendWithAntigravityCli(agyStandIn(dir, { signedOut: true }).program, spec('gemini-4-neon')), /not signed in; open agy once/);
    await assert.rejects(sendWithAntigravityCli(agyStandIn(dir, { steps: [{ stop: 'refusal' }] }).program, spec('gemini-4-neon')), /usage limit is reached/);

    // agy's usage text names quota, which is no usage limit: the refusal reads as a stop.
    const refused = sendWithAntigravityCli(agyStandIn(dir, { exitAtStart: { stderr: AGY_FLAG_REFUSAL, code: 2 } }).program, spec('gemini-4-neon'));
    await assert.rejects(refused, (error: Error) => {
      assert.equal(error.message, 'Antigravity stopped before it answered (exit code 2)');
      return true;
    });

    const unoffered = agyStandIn(dir);
    await assert.rejects(sendWithAntigravityCli(unoffered.program, spec('gemini-3.8-flash')), /does not offer gemini-3\.8-flash on this sign-in/);
    assert.equal((unoffered.seen() as AgySeen).received.some(entry => entry.method === 'session/prompt'), false, 'no prompt is sent');

    const unconfirmed = agyStandIn(dir, { thinking: 'ignored' });
    await assert.rejects(sendWithAntigravityCli(unconfirmed.program, spec('gemini-4-neon')), /did not confirm low thinking for gemini-4-neon/);
    assert.equal((unconfirmed.seen() as AgySeen).received.some(entry => entry.method === 'session/prompt'), false, 'no prompt is sent');

    await assert.rejects(sendWithAntigravityCli(agyStandIn(dir, { steps: [{ say: 'I could not read the files.' }, { stop: 'end_turn' }, { usage: AGY_USAGE }] }).program, spec('gemini-4-neon')), /without a JSON object/);

    const hung = agyStandIn(dir, { steps: [{ hang: true }] });
    await assert.rejects(sendWithAntigravityCli(hung.program, spec('gemini-4-neon', { timeoutMs: 1_500 })), /timed out after 2 seconds/);
    assert.equal((hung.seen() as AgySeen).received.some(entry => entry.method === 'session/cancel'), true, 'the turn is cancelled');

    await assert.rejects(sendWithAntigravityCli(agyStandIn(dir).program, spec('claude-opus-5-5')), /Gemini models only/);

    const marker = path.join(dir, 'agy-ran');
    const untouched = standIn(dir, 'agy-status', {}, `fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    const state = await antigravityState(untouched.program);
    assert.equal(state.state, 'installed');
    assert.match(state.note, /not checked until the first agy call/);
    assert.equal(fs.existsSync(marker), false);
    assert.equal((await antigravityState(null)).state, 'off');
  });
});

test('Formal verification (bounded, every ordered choice of the four permission option kinds, 65 questions): the Antigravity route never allows a tool, picking a reject option when one is offered and otherwise cancelling', () => {
  const kinds = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];
  const questions: string[][] = [];
  const choose = (picked: string[]) => {
    questions.push(picked);
    for (const kind of kinds) if (!picked.includes(kind)) choose([...picked, kind]);
  };
  choose([]);
  assert.equal(questions.length, 65);
  for (const picked of questions) {
    const options = picked.map(kind => ({ optionId: `${kind}-id`, name: kind, kind }));
    const answer = permissionAnswer({ sessionId: 's', toolCall: { toolCallId: 'c', kind: 'edit' }, options });
    const rejects = picked.filter(kind => kind.startsWith('reject_'));
    if (rejects.length === 0) {
      assert.deepEqual(answer, { outcome: { outcome: 'cancelled' } }, picked.join(', ') || 'no options');
      continue;
    }
    // Reject once comes first when offered, so no rule is remembered.
    const expected = picked.includes('reject_once') ? 'reject_once' : 'reject_always';
    assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: `${expected}-id` } }, picked.join(', '));
  }
});

test('Formal verification (bounded, every ACP tool kind and a call with no kind, at every status, named when the call starts or only then, 88 turns): an Antigravity answer is refused exactly when agy reports as completed a tool other than a read, a search or thinking', () => {
  // The protocol's tool kinds and call statuses, and a call that names no kind, which the protocol
  // counts as other. A read-only subagent keeps only reads, searches and thinking for its two files.
  const kinds = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other', undefined];
  const kept = new Set(['read', 'search', 'think']);
  const statuses = ['pending', 'in_progress', 'completed', 'failed'];
  let cases = 0;
  for (const kind of kinds) {
    for (const status of statuses) {
      const named = kind === undefined ? {} : { kind };
      const inOne = [{ sessionUpdate: 'tool_call', toolCallId: 'call-0', ...named, status }];
      const later = [{ sessionUpdate: 'tool_call', toolCallId: 'call-0', ...named, status: 'pending' }, { sessionUpdate: 'tool_call_update', toolCallId: 'call-0', status }];
      for (const updates of [inOne, later]) {
        cases++;
        const expected = status === 'completed' && !kept.has(kind ?? 'other') ? kind ?? 'other' : null;
        assert.equal(forbiddenRun(updates), expected, `${kind ?? 'no kind'} ${status} in ${updates.length} updates`);
      }
    }
  }
  assert.equal(cases, 88);
});
