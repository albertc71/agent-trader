// Intent: the approved plan's engine watchdog stops when the engine is stopped on purpose, and npm start
// still runs nothing in the background: Ctrl+C, a stop of the engine alone, or npm start ending at once
// each leave no engine running and the data folder free for the next; a stop asked for lets the engine
// close its stores and let its lock go itself.
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireEngineLock } from '../loop/engine-lock.ts';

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

async function until(done: () => boolean, failure: () => string): Promise<void> {
  for (let wait = 0; !done(); wait++) {
    if (wait === 200) assert.fail(failure());
    await new Promise(resolve => setTimeout(resolve, 50));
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
  // npm start and its engine each get the Ctrl+C, and either one's copy can reach the watchdog first, so
  // its line is npm start's stop or the engine's word that it is stopping. Either way the watchdog stops
  // once, at the Ctrl+C, not at the engine's exit: an engine stuck while stopping would be started again.
  const stop = /(Stopped on purpose; the watchdog stops\.|The engine is stopping on purpose; the watchdog stops with it\.)\n/g;
  assert.equal(run.log().match(stop)?.length, 1, run.log());
  assert.match(run.log(), new RegExp(`${stop.source}$`));
});

test('a Ctrl+C reaching the engine while the launcher\'s stop of it is under way does not force it', { skip: !posix && 'Ctrl+C reaches a process group on POSIX' }, async t => {
  const run = await npmStart(t);
  const url = /dashboard listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(run.output());
  assert.ok(url, run.output());
  const token = /const CSRF_TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url[1])).text())?.[1];
  assert.ok(token);
  // A dashboard request whose body has not come yet keeps the engine's stop from finishing, as a
  // person's request in flight does, so the Ctrl+C that follows the launcher's stop finds it under way.
  const request = connect(Number(url[2]), '127.0.0.1');
  t.after(() => request.destroy());
  let answer = '';
  request.on('data', chunk => { answer += chunk; });
  request.write(`POST /api/kill-switch HTTP/1.1\r\nHost: 127.0.0.1:${url[2]}\r\nX-CSRF-Token: ${token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n`);
  await until(() => answer.startsWith('HTTP/1.1 100 Continue'), () => `the dashboard did not take the request: ${answer}`);
  process.kill(run.child.pid!, 'SIGINT');
  await until(() => /Stopping agent-trader \(launcher\)/.test(run.output()), () => `the launcher did not stop the engine: ${run.output()}`);
  process.kill(run.engine, 'SIGINT');
  // The body goes after the Ctrl+C, so the engine reads it no earlier than the signal, and its stop
  // cannot finish before the request's connection closes, a later step of that same turn.
  request.end('{}');
  const [code] = await run.exited();
  assert.equal(code, 0, run.output());
  await gone(run.engine);
  assert.match(answer, /HTTP\/1\.1 400/);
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
  // Windows ends the engine with npm start's job, before it can let its lock go itself; either way the
  // next engine can take the folder.
  acquireEngineLock(run.data).release();
});
