// Intent: the approved Phase 3 scope - PreToolUse hooks as offline defence in depth in the research
// worktree, refusing agent edits of the signed registry, the journal, the risk limits and dotenv files.
// Each call is the JSON a coding agent's PreToolUse hook receives on stdin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../../.claude/hooks/guard.mjs', import.meta.url));
const run = (tool_name: string, tool_input: Record<string, unknown>) =>
  spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input }), encoding: 'utf8' });

test('Spec guard hook: edits of protected files are refused however the path is spelled, others pass', () => {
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
  assert.equal(spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' }).status, 2);
});