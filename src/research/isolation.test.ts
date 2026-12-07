// Intent: the approved Phase 3 scope - offline strategy discovery runs in an isolated worktree with
// zero broker Write keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_MODULES, isolationProblems } from './isolation.ts';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

test('Spec research isolation: the main checkout, an eToro key in the environment or an order journal refuses the run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'research-isolation-'));
  try {
    const worktree = { gitDir: join(dir, 'main', '.git', 'worktrees', 'research'), gitCommonDir: join(dir, 'main', '.git'), env: { PATH: 'x' }, dataDir: join(dir, 'data') };
    assert.deepEqual(isolationProblems(worktree), []);
    assert.deepEqual(isolationProblems({ ...worktree, gitDir: join(dir, 'main', '.git') }), ['this is the main checkout; research runs only in a linked worktree (git worktree add)']);
    assert.deepEqual(isolationProblems({ ...worktree, env: { ETORO_WRITE_USER_KEY: 'example-demo-write-key', ETORO_EMPTY: '' } }), ['the environment holds ETORO_WRITE_USER_KEY']);
    mkdirSync(worktree.dataDir);
    writeFileSync(join(worktree.dataDir, 'orders.sqlite'), '');
    assert.equal(isolationProblems(worktree).length, 1);
    assert.match(isolationProblems(worktree)[0], /orders\.sqlite exists/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The repository-relative module files a file imports, statically or dynamically, by relative path.
function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const specs = [...text.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(\s*'([^']+)'\s*\)|^\s*import\s+'([^']+)'/gm)].map(m => m[1] ?? m[2] ?? m[3]);
  return specs.filter(spec => spec.startsWith('.')).map(spec => resolve(dirname(file), spec));
}

function reachable(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...importsOf(file));
  }
  return new Set([...seen].map(file => relative(ROOT, file).replace(/\\/g, '/')));
}

const researchEntries = () => [
  join(ROOT, 'scripts', 'research.ts'),
  ...readdirSync(join(ROOT, 'src', 'research')).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).map(f => join(ROOT, 'src', 'research', f)),
];

// Formal verification (bounded check): "No module the research command or the research plane loads
// can read the broker Write keys or send an order." Every module reachable by relative import from
// scripts/research.ts and src/research - the whole graph, not a sample - is matched against the
// forbidden modules.
test('Formal research isolation: no module the research plane imports reaches broker keys or order placement', () => {
  const modules = reachable(researchEntries());
  const reached = [...modules].filter(m => FORBIDDEN_MODULES.some(rule => rule.test(m)));
  assert.deepEqual(reached, []);
  assert.ok(modules.has('src/keystore.ts') && modules.has('src/lab/trial.ts') && modules.has('src/llm/caller.ts'), 'the walk must reach the modules research does use');
  // The walk itself finds a forbidden import where one exists.
  assert.ok([...reachable([join(ROOT, 'scripts', 'universe-probe.ts')])].some(m => FORBIDDEN_MODULES.some(rule => rule.test(m))));
});
