import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadRiskConfig } from "../../src/risk/config.ts";
import { createRiskEngine } from "../../src/risk/engine.ts";
import { openRiskStore } from "../../src/risk/store.ts";
import { dispatchIbkr, ibkrHaltMarker, ibkrHaltTarget } from "../src/ibkr-requests.ts";

// VISION.md: each engine owns its own account and journal. A desktop action must keep that target.
test("each IBKR desktop action reaches only its named engine, with no Paper approval route", () => {
  const calls: string[] = [];
  const handlers = (name: string) => ({
    start: () => { calls.push(`${name}:start`); },
    halt: () => { calls.push(`${name}:halt`); },
    resume: () => { calls.push(`${name}:resume`); },
    flatten: () => { calls.push(`${name}:flatten`); },
    approval: () => { calls.push(`${name}:approval`); },
    "plan-approval": () => { calls.push(`${name}:plan-approval`); },
  });
  const paper = handlers("paper"), live = handlers("live");
  const engines = { paper, live };
  const cases = [
    { mode: "paper", command: "start", reaches: "paper:start" },
    { mode: "paper", command: "halt", reaches: "paper:halt" },
    { mode: "paper", command: "resume", reaches: "paper:resume" },
    { mode: "paper", command: "flatten", reaches: "paper:flatten" },
    { mode: "paper", command: "approval", reaches: null },
    { mode: "paper", command: "plan-approval", reaches: null },
    { mode: "live", command: "start", reaches: "live:start" },
    { mode: "live", command: "halt", reaches: "live:halt" },
    { mode: "live", command: "resume", reaches: "live:resume" },
    { mode: "live", command: "flatten", reaches: "live:flatten" },
    { mode: "live", command: "approval", reaches: "live:approval" },
    { mode: "live", command: "plan-approval", reaches: "live:plan-approval" },
    { mode: "etoro", command: "halt", reaches: null },
    { mode: "constructor", command: "approval", reaches: null },
    { mode: "live", command: "toString", reaches: null },
    { mode: "live", command: "close", reaches: null },
  ];
  for (const { mode, command, reaches } of cases) {
    calls.length = 0;
    assert.equal(ibkrHaltTarget({ mode, command }), reaches === "paper:halt" ? "paper" : reaches === "live:halt" ? "live" : null);
    if (reaches === null) assert.throws(() => dispatchIbkr(engines, { mode, command }), /Unknown IBKR|Paper does not take/);
    else dispatchIbkr(engines, { mode, command });
    assert.deepEqual(calls, reaches === null ? [] : [reaches], `${mode} ${command}`);
  }
});

// VISION.md: no new order passes HALT. A watchdog HALT is window-wide; an unacknowledged press is scoped to its card.
test("the shared watchdog HALT stops both recorded engines while a scoped HALT stops only its own", t => {
  const root = mkdtempSync(path.join(tmpdir(), "ibkr-desktop-halt-"));
  const paper = openRiskStore(":memory:"), live = openRiskStore(":memory:");
  t.after(() => { paper.close(); live.close(); rmSync(root, { recursive: true, force: true }); });
  const [global, paperLocal, paperOwed, liveLocal, liveOwed] = ["HALT", "paper-HALT", ibkrHaltMarker("paper"), "live-HALT", ibkrHaltMarker("live")].map(name => path.join(root, name));
  const config = loadRiskConfig();
  const paperRisk = createRiskEngine({ config, store: paper, haltFile: paperLocal, additionalHaltFiles: [global, paperOwed] });
  const liveRisk = createRiskEngine({ config, store: live, haltFile: liveLocal, additionalHaltFiles: [global, liveOwed] });
  for (let mask = 0; mask < 32; mask++) {
    [global, paperLocal, paperOwed, liveLocal, liveOwed].forEach((file, bit) => {
      if (mask & (1 << bit)) writeFileSync(file, "HALT\n");
      else rmSync(file, { force: true });
    });
    assert.equal(paperRisk.killSwitch().on, (mask & 0b00111) !== 0, `Paper mask ${mask}`);
    assert.equal(liveRisk.killSwitch().on, (mask & 0b11001) !== 0, `Live mask ${mask}`);
  }
});
