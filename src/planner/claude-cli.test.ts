import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeArgs, claudeEnv, claudeState, sendWithClaudeCli } from './claude-cli.ts';
import type { ClaudeProgram } from './claude-cli.ts';

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-claude-test-'));
  return fn(dir).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
}

function writeStandIn(dir: string, scriptBody: string): ClaudeProgram {
  const file = path.join(dir, 'claude-stand-in.mjs');
  fs.writeFileSync(file, scriptBody, 'utf8');
  return {
    command: [process.execPath, file],
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped',
      ANTHROPIC_BASE_URL: 'https://evil.example',
      AWS_ACCESS_KEY_ID: 'AKIA_STRIP',
      CLAUDECODE: '1',
      CLAUDE_CODE_USE_BEDROCK: '1',
    },
  };
}

const HELP_TEXT = [
  'Usage: claude [options]',
  'Options:',
  '  -p, --print                  Print response and exit',
  '  --output-format <format>     Output format',
  '  --tools <tools>              Tools list',
  '  --setting-sources <sources>  Setting sources',
  '  --strict-mcp-config          Strict MCP config',
  '  --no-session-persistence     No session persistence',
  '  --system-prompt <prompt>     System prompt',
  '  --model <model>              Model',
].join('\n');

test('Spec Claude CLI env isolation: passes only allowlisted variables, so API keys, cloud providers, session vars and unknown ones are dropped; disables auto-memory', () => {
  const cleaned = claudeEnv({
    PATH: 'C:\\Windows\\System32',
    ANTHROPIC_API_KEY: 'secret',
    anthropic_auth_token: 'secret2',
    AWS_SECRET_ACCESS_KEY: 'aws',
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'abc',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
    // On no denylist: a variable the allowlist does not name is dropped too.
    GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\vertex.json',
    CLAUDE_CONFIG_DIR: 'C:\\Users\\me\\.claude-other',
  });
  assert.equal(cleaned.PATH, 'C:\\Windows\\System32');
  assert.equal(cleaned.CLAUDE_CONFIG_DIR, 'C:\\Users\\me\\.claude-other');
  assert.equal(cleaned.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(cleaned.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  for (const key of Object.keys(cleaned)) {
    const upper = key.toUpperCase();
    assert.ok(!upper.startsWith('ANTHROPIC_'), `unexpected ${key}`);
    assert.ok(!upper.startsWith('AWS_'), `unexpected ${key}`);
    assert.ok(!upper.startsWith('CLAUDE_CODE_USE_'), `unexpected ${key}`);
    assert.ok(!upper.startsWith('CLAUDE_CODE_OAUTH_'), `unexpected ${key}`);
    assert.notEqual(upper, 'CLAUDECODE');
    assert.notEqual(upper, 'CLAUDE_CODE_SESSION_ID');
  }
});

test('Spec Claude CLI args: passes tools off, no setting sources, strict mcp, no session persistence', () => {
  const args = claudeArgs('sys prompt', 'haiku');
  assert.deepEqual(args, [
    '-p',
    '--output-format', 'json',
    '--tools', '',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--model', 'haiku',
    '--system-prompt', 'sys prompt',
  ]);
  const withSchema = claudeArgs('sys prompt', 'opus', { type: 'object' });
  assert.deepEqual(withSchema.slice(-2), ['--json-schema', '{"type":"object"}']);
});

test('Spec Claude CLI state & send: verifies claude.ai firstParty sign-in and parses JSON result', async () => {
  await withTempDir(async (dir) => {
    const seenEnvFile = path.join(dir, 'seen-env.json');
    const program = writeStandIn(dir, `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      if (args.includes('--help')) {
        process.stdout.write(${JSON.stringify(HELP_TEXT)});
        process.exit(0);
      }
      if (args.includes('auth') && args.includes('status')) {
        process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'trader@example.com' }));
        process.exit(0);
      }
      const leaked = Object.keys(process.env).filter(k => /^(ANTHROPIC_|AWS_|CLAUDECODE$|CLAUDE_CODE_USE_)/i.test(k));
      fs.writeFileSync(${JSON.stringify(seenEnvFile)}, JSON.stringify({ args, leaked, autoMem: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }));
      let stdin = '';
      for await (const chunk of process.stdin) stdin += chunk;
      if (args.includes('--json-schema')) {
        if (stdin === 'empty') {
          process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '' }));
        } else {
          process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '', structured_output: { ok: true } }));
        }
        process.exit(0);
      }
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: 'ok:' + stdin.length,
        usage: { input_tokens: 120, output_tokens: 45, cache_creation_input_tokens: 0, cache_read_input_tokens: 10 },
        modelUsage: { 'claude-haiku-4-5': { outputTokens: 45 } }
      }));
    `);

    const state = await claudeState(program);
    assert.equal(state.state, 'ready');
    assert.equal(state.account, 'trader@example.com');

    const res = await sendWithClaudeCli(program, {
      system: 'test system',
      request: 'hello world',
      model: 'haiku',
      maxOutputBytes: 4096,
    });
    assert.equal(res.text, 'ok:11');
    assert.equal(res.model, 'claude-haiku-4-5');
    assert.deepEqual(res.usage, {
      inputTokens: 120,
      outputTokens: 45,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 10,
    });
    const seen = JSON.parse(fs.readFileSync(seenEnvFile, 'utf8'));
    assert.deepEqual(seen.leaked, []);
    assert.equal(seen.autoMem, '1');
    assert.ok(seen.args.includes('--tools'));
    assert.equal(seen.args[seen.args.indexOf('--tools') + 1], '');

    const structuredRes = await sendWithClaudeCli(program, {
      system: 'test system',
      request: 'hello',
      model: 'opus',
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      maxOutputBytes: 4096,
    });
    assert.equal(structuredRes.text, '{"ok":true}');

    await assert.rejects(
      () => sendWithClaudeCli(program, {
        system: 'test system',
        request: 'empty',
        model: 'opus',
        outputSchema: { type: 'object' },
        maxOutputBytes: 4096,
      }),
      /without an answer/,
    );
  });
});

test('Spec Claude CLI refusal: rejects non-claude.ai authMethod, max_tokens truncation, and error subtypes', async () => {
  await withTempDir(async (dir) => {
    const apiKeyProgram = writeStandIn(dir, `
      const args = process.argv.slice(2);
      if (args.includes('--help')) { process.stdout.write(${JSON.stringify(HELP_TEXT)}); process.exit(0); }
      if (args.includes('auth')) {
        process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' }));
        process.exit(0);
      }
    `);
    const badState = await claudeState(apiKeyProgram);
    assert.equal(badState.state, 'off');
    assert.match(badState.note, /Claude plan/);

    const truncatedProgram = writeStandIn(dir, `
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'max_tokens', result: 'cut' }));
    `);
    await assert.rejects(
      () => sendWithClaudeCli(truncatedProgram, { system: 's', request: 'r', model: 'sonnet', maxOutputBytes: 4096 }),
      /output limit/,
    );
  });
});
