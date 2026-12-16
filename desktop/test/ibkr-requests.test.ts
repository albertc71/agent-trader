import assert from "node:assert/strict";
import test from "node:test";
import { dispatchIbkr } from "../src/ibkr-requests.ts";

// VISION.md: each engine owns its own account and journal. A desktop action must keep that target.
test("each IBKR desktop action reaches only its named engine, with no Paper approval route", () => {
  const calls: string[] = [];
  const handlers = (name: string) => ({
    start: () => { calls.push(`${name}:start`); },
    halt: () => { calls.push(`${name}:halt`); },
    resume: () => { calls.push(`${name}:resume`); },
    flatten: () => { calls.push(`${name}:flatten`); },
    approval: () => { calls.push(`${name}:approval`); },
  });
  const paper = handlers("paper"), live = handlers("live");
  const engines = { paper, live };
  const cases = [
    { mode: "paper", command: "start", reaches: "paper:start" },
    { mode: "paper", command: "halt", reaches: "paper:halt" },
    { mode: "paper", command: "resume", reaches: "paper:resume" },
    { mode: "paper", command: "flatten", reaches: "paper:flatten" },
    { mode: "paper", command: "approval", reaches: null },
    { mode: "live", command: "start", reaches: "live:start" },
    { mode: "live", command: "halt", reaches: "live:halt" },
    { mode: "live", command: "resume", reaches: "live:resume" },
    { mode: "live", command: "flatten", reaches: "live:flatten" },
    { mode: "live", command: "approval", reaches: "live:approval" },
    { mode: "etoro", command: "halt", reaches: null },
    { mode: "constructor", command: "approval", reaches: null },
    { mode: "live", command: "toString", reaches: null },
    { mode: "live", command: "close", reaches: null },
  ];
  for (const { mode, command, reaches } of cases) {
    calls.length = 0;
    if (reaches === null) assert.throws(() => dispatchIbkr(engines, { mode, command }), /Unknown IBKR|Paper does not take/);
    else dispatchIbkr(engines, { mode, command });
    assert.deepEqual(calls, reaches === null ? [] : [reaches], `${mode} ${command}`);
  }
});
