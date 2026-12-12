import assert from "node:assert/strict";
import test from "node:test";
import { createActivation } from "../src/panel/activation.ts";

// The approved plan starts trading only when the window asks. Review of this branch requires one activation per engine.
test("the window shares each engine's start and retries a failed start", async () => {
  const idle = { engine: { startedAt: "2026-12-07T14:45:00Z" }, status: { running: false }, account: { cashCents: null } };
  const running = { ...idle, status: { running: true } };
  const valued = { ...running, account: { cashCents: 1_000_000 } };
  type State = typeof idle | typeof valued;
  const calls: { name: string; resolve: (state: State) => void; reject: (error: Error) => void }[] = [];
  const shown: State[] = [];
  const errors: unknown[] = [];
  const apply = createActivation<State>(
    name => new Promise((resolve, reject) => calls.push({ name, resolve, reject })),
    state => shown.push(state),
    error => errors.push(error),
  );
  function takeActivation() {
    assert.deepEqual(calls.map(call => call.name), ["trader.start", "trader.state"]);
    return calls.splice(0);
  }

  apply(idle);
  apply(structuredClone(idle));
  apply(structuredClone(idle));
  const [start, followUp] = takeActivation();
  assert.deepEqual(shown, []);
  apply(running);
  assert.deepEqual(shown, [running]);
  start.resolve(valued);
  await Promise.resolve();
  followUp.resolve(running);
  await Promise.resolve();
  assert.deepEqual(shown, [running, valued]);
  apply(idle);
  assert.equal(calls.length, 0);

  const restarted = { ...idle, engine: { startedAt: "2026-12-07T14:46:00Z" } };
  apply(restarted);
  const [failedStart, late] = takeActivation();
  const failure = new Error("start failed");
  failedStart.reject(failure);
  await Promise.resolve();
  assert.deepEqual(errors, [failure]);
  apply(restarted);
  const [retry, progress] = takeActivation();
  const waiting = { ...running, engine: restarted.engine };
  const ready = { ...valued, engine: restarted.engine };
  late.resolve(waiting);
  progress.resolve(waiting);
  await Promise.resolve();
  assert.deepEqual(shown.slice(2), [waiting]);
  retry.resolve(ready);
  await Promise.resolve();
  assert.deepEqual(shown.slice(2), [waiting, ready]);
});
