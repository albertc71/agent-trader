// Intent: the approved Phase 3 scope - PreToolUse hooks as offline defence in depth in the research
// worktree only, refusing agent edits of the signed registry, the journal, the risk limits and dotenv
// files there. Each call is the JSON a coding agent's PreToolUse hook receives on stdin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../../.claude/hooks/guard.mjs', import.meta.url));
const research = mkdtempSync(join(tmpdir(), 'research-worktree-'));
writeFileSync(join(research, '.research-worktree'), '');
const development = mkdtempSync(join(tmpdir(), 'development-checkout-'));
process.on('exit', () => { for (const dir of [research, development]) rmSync(dir, { recursive: true, force: true }); });
const hook = (input: string, projectDir: string) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir } });
const run = (tool_name: string, tool_input: Record<string, unknown>, projectDir = research) =>
  hook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input }), projectDir);

test('Spec guard hook: in a research worktree, edits of protected files are refused however the path is spelled, others pass', () => {
  const refused = [
    ['Write', { file_path: 'C:\\Users\\example\\agent-trader\\registry\\approved.json', content: '{}' }],
    ['Edit', { file_path: 'C:/Users/example/agent-trader/Registry/Ladder.JSON', old_string: 'a', new_string: 'b' }],
    ['MultiEdit', { file_path: '/home/example/agent-trader/journal/000003-pullback.json', edits: [] }],
    ['Edit', { file_path: 'config\\risk.json', old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: 'config/old/../ops.json', content: '{}' }],
    ['Write', { file_path: '.env.local', content: 'ETORO_WRITE_USER_KEY=x' }],
  ] as const;
  for (const [tool, input] of refused) {
    const out = run(tool, input);
    assert.equal(out.status, 2, `${tool} ${input.file_path}`);
    assert.match(out.stderr, /^guard: .+ is protected: /);
  }
  for (const [tool, input] of [
    ['Write', { file_path: 'C:\\Users\\example\\agent-trader\\research\\notes.md', content: 'x' }],
    ['Edit', { file_path: 'src/lab/registry.ts', old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: 'templates/journal-notes.json', content: '{}' }],
  ] as const) assert.equal(run(tool, input).status, 0, input.file_path);
  assert.equal(hook('not json', research).status, 2);
});

test('Spec guard hook: outside a research worktree every edit passes, protected files included', () => {
  for (const [tool, input] of [
    ['Edit', { file_path: 'config\\risk.json', old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: 'config/ops.json', content: '{}' }],
  ] as const) assert.equal(run(tool, input, development).status, 0, input.file_path);
});

test('Spec guard hook: npm run research marks a linked worktree only after its isolation checks pass', () => {
  const SCRIPT = fileURLToPath(new URL('../../scripts/research.ts', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'research-marker-'));
  try {
    const main = join(scratch, 'main');
    const linked = join(scratch, 'linked');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ETORO|GIT_)/i.test(name)));
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stderr);
    };
    const research = (cwd: string) => spawnSync(process.execPath, [SCRIPT, 'status'], { cwd, encoding: 'utf8', env });
    spawnSync('git', ['init', '-q', main], { encoding: 'utf8', env });
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(main, 'worktree', 'add', '-q', linked);

    const refused = research(main);
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.equal(existsSync(join(main, '.research-worktree')), false);

    const allowed = research(linked);
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.equal(existsSync(join(linked, '.research-worktree')), true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
