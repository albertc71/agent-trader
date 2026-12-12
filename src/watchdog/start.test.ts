// Intent: the approved plan's engine watchdog stops when the engine is stopped on purpose, and npm start
// still runs nothing in the background: Ctrl+C, a stop of the engine alone, or npm start ending at once
// each leave no engine running, after the engine has closed its stores and let its lock go.
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const posix = process.platform !== 'win32';

// npm start on recorded answers inside the London session, in a scratch data folder.
async function npmStart(t: { after(fn: () => void): void }, options: { group?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-trader-start-'));
  const data = join(root, 'data');
  const fixtures = join(root, 'fixtures.json');
  writeFileSync(fixtures, JSON.stringify({ now: '2026-12-07T14:45:00.000Z', portfolio: { cashCents: 1_000_000, heldOrders: [], positions: [] } }));
  const child = spawn(process.execPath, ['scripts/start.ts', '--port', '0', '--data', data, '--fixtures', fixtures], { stdio: ['ignore', 'pipe', 'pipe'], detached: options.group });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  const ended = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  let engine = 0;
  // A check that failed can leave either process running; neither may outlive the test.
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (engine && running(engine)) process.kill(engine, 'SIGKILL');
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // npm start's exit, failing the check when it has not come within 10 seconds of being asked for.
  const exited = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([ended, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`npm start is still running: ${out}`)), 10_000); })]);
    } finally {
      clearTimeout(timer);
    }
  };
  // A start takes several seconds while other test files run beside it; the wait only bounds one that hangs.
  const deadline = Date.now() + 30_000;
  while (!/watchdog: Watching the engine/.test(out)) {
    if (child.exitCode !== null) assert.fail(`npm start exited early with ${child.exitCode}: ${out}`);
    if (Date.now() > deadline) assert.fail(`npm start did not report its engine ready: ${out}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  engine = Number(readFileSync(join(data, 'engine.lock.pid'), 'utf8'));
  return { child, data, engine, exited, output: () => out, log: () => readFileSync(join(data, 'watchdog.log'), 'utf8') };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<void> {
  for (let wait = 0; running(pid); wait++) {
    if (wait === 200) assert.fail(`process ${pid} is still running`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('Ctrl+C stops npm start and its engine once, gracefully, and the watchdog with them', { skip: !posix && 'Ctrl+C reaches a process group on POSIX' }, async t => {
  const run = await npmStart(t, { group: true });
  assert.notEqual(run.engine, run.child.pid);
  // Ctrl+C in a terminal signals every process of the foreground group: npm start and its engine.
  process.kill(-run.child.pid!, 'SIGINT');
  const [code] = await run.exited();
  assert.equal(code, 0, run.output());
  await gone(run.engine);
  assert.equal(run.output().match(/Stopping agent-trader/g)?.length, 1, run.output());
  assert.doesNotMatch(run.output(), /Force exiting/);
  // The engine let its lock go itself, which a forced exit does not.
  assert.equal(existsSync(join(run.data, 'engine.lock.pid')), false);
  assert.match(run.log(), /Stopped on purpose; the watchdog stops\.\n/);
});

test('the launcher\'s stop reaching the engine before the same Ctrl+C does stops it once, gracefully', { skip: !posix && 'Ctrl+C reaches a process group on POSIX' }, async t => {
  const run = await npmStart(t);
  // Held still, the engine takes the launcher's stop first once it runs again: Node handles a signal
  // after the channel's message that was waiting with it.
  process.kill(run.engine, 'SIGSTOP');
  process.kill(run.child.pid!, 'SIGINT');
  for (let wait = 0; !/watchdog: Stopped on purpose/.test(run.output()); wait++) {
    if (wait === 200) assert.fail(`npm start did not stop: ${run.output()}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  process.kill(run.engine, 'SIGINT');
  process.kill(run.engine, 'SIGCONT');
  const [code] = await run.exited();
  assert.equal(code, 0, run.output());
  await gone(run.engine);
  assert.equal(run.output().match(/Stopping agent-trader/g)?.length, 1, run.output());
  assert.doesNotMatch(run.output(), /Force exiting/);
  assert.equal(existsSync(join(run.data, 'engine.lock.pid')), false);
});

test('an engine stopped on its own ends npm start with it, and is not started again', { skip: !posix && 'SIGTERM is handled on POSIX' }, async t => {
  const run = await npmStart(t);
  process.kill(run.engine, 'SIGTERM');
  const [code] = await run.exited();
  assert.equal(code, 0, run.output());
  await gone(run.engine);
  assert.equal(existsSync(join(run.data, 'engine.lock.pid')), false);
  assert.match(run.log(), /The engine is stopping on purpose; the watchdog stops with it\.\n$/);
});

test('npm start ended at once leaves no engine running', async t => {
  const run = await npmStart(t);
  run.child.kill('SIGKILL');
  await run.exited();
  await gone(run.engine);
  assert.equal(existsSync(join(run.data, 'engine.lock.pid')), false);
});
