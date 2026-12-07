// The desktop app plan's rule: only one trading loop runs per data folder, whichever of npm start and
// the desktop app's engine starts first, and a refusal names the process that holds the folder.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireEngineLock, createRuntime, EngineLockedError } from './runtime.ts';
import type { EngineLock } from './runtime.ts';

function scratch(t: import('node:test').TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

test('a second engine on the same data folder is refused, naming the holder, until the first lets go', t => {
  const dir = scratch(t);
  const first = acquireEngineLock(dir, 4242);
  assert.throws(() => acquireEngineLock(dir, 5151), (error: unknown) =>
    error instanceof EngineLockedError && error.holderPid === 4242 && /process 4242/.test(error.message));
  first.release();
  assert.equal(existsSync(join(dir, 'engine.lock.pid')), false);
  const second = acquireEngineLock(dir, 5151);
  second.release();
});

test('engines on different data folders do not refuse each other', t => {
  const a = acquireEngineLock(scratch(t));
  const b = acquireEngineLock(scratch(t));
  a.release();
  b.release();
});

// Formal verification, bounded check: every sequence of 5 steps, each a start or stop of engine A or
// engine B (4^5 = 1,024 sequences), run on the real lock and checked after every step, so every shorter
// order is checked as a prefix. Expected answers come from the rule itself: a start succeeds exactly
// when the other engine holds nothing. A start of an engine already holding is not a step a real
// engine takes and is skipped.
test('bounded check: two engines starting and stopping in every order never both hold one data folder', t => {
  const dir = scratch(t);
  type Step = 'startA' | 'startB' | 'stopA' | 'stopB';
  const steps: Step[] = ['startA', 'startB', 'stopA', 'stopB'];
  let sequences = 0;
  const run = (prefix: Step[]) => {
    if (prefix.length === 5) {
      sequences++;
      const held: Record<'A' | 'B', EngineLock | null> = { A: null, B: null };
      try {
        for (const step of prefix) {
          const engine = step.endsWith('A') ? 'A' : 'B';
          const other = engine === 'A' ? 'B' : 'A';
          if (step.startsWith('stop')) {
            held[engine]?.release();
            held[engine] = null;
            continue;
          }
          if (held[engine]) continue;
          const expectRefusal = held[other] !== null;
          try {
            held[engine] = acquireEngineLock(dir, engine === 'A' ? 1 : 2);
            assert.equal(expectRefusal, false, `${prefix.join(',')}: ${engine} started while ${other} held the folder`);
          } catch (error) {
            if (!(error instanceof EngineLockedError)) throw error;
            assert.equal(expectRefusal, true, `${prefix.join(',')}: ${engine} was refused on a free folder`);
            assert.equal(error.holderPid, other === 'A' ? 1 : 2, `${prefix.join(',')}: refusal named the wrong holder`);
          }
        }
      } finally {
        held.A?.release();
        held.B?.release();
      }
      return;
    }
    for (const step of steps) run([...prefix, step]);
  };
  run([]);
  assert.equal(sequences, 1024);
});

// A crashed engine never runs its release; the operating system's file lock must go with the process.
test('an engine that is killed leaves the data folder free for the next one', async t => {
  const dir = scratch(t);
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireEngineLock } from ${JSON.stringify(new URL('./runtime.ts', import.meta.url).href)};
    // Kept reachable: a collected DatabaseSync closes its file and lets the lock go while the holder lives.
    globalThis.engineLock = acquireEngineLock(${JSON.stringify(dir)});
    console.log('held');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(holder, 'exit');
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on('data', chunk => { if (String(chunk).includes('held')) resolve(); });
      holder.on('exit', code => reject(new Error(`holder exited early with ${code}`)));
    });
    assert.throws(() => acquireEngineLock(dir), (error: unknown) => error instanceof EngineLockedError && error.holderPid === holder.pid);
  } finally {
    holder.kill('SIGKILL');
    await exited;
  }
  acquireEngineLock(dir).release();
});

// A cap the loop cannot apply (not a positive whole number of cents) would lift the order cap without a
// word, so it is refused before the data folder is touched, whichever entry point passes it.
test('an order cap that is not a positive whole number of cents is refused before anything starts', async t => {
  const dir = scratch(t);
  // A recorded run, so even a runtime that wrongly starts reads no key and sends nothing.
  const fixturesPath = join(dir, 'fixtures.json');
  writeFileSync(fixturesPath, '{}');
  for (const maxOrderCents of [Number('abc'), 0, -500, 2.5]) {
    let started: Awaited<ReturnType<typeof createRuntime>> | null = null;
    await assert.rejects(
      createRuntime({ dataDir: join(dir, 'data'), riskConfigPath: 'config/risk.json', plannerConfigPath: 'config/planner.json', llmConfigPath: 'config/llm.json', maxOrderCents, fixturesPath, log: () => {} })
        .then(async runtime => { started = runtime; await runtime.close(); }),
      /--max-order-cents must be a positive integer/,
      String(maxOrderCents),
    );
    assert.equal(started, null);
    assert.equal(existsSync(join(dir, 'data')), false, `no data folder for ${maxOrderCents}`);
  }
});
