import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';

export async function digest(file, expected) {
  assert(lstatSync(file).isFile());
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const actual = hash.digest('hex');
  if (expected !== undefined) assert.equal(actual, expected);
  return actual;
}

export function cycle(state) {
  assert.equal(state.status.running, true);
  assert.equal(state.status.lastTickAt, '2026-12-07T14:45:00.000Z');
  assert.equal(state.orders.fills.length, 1);
  const [fill] = state.orders.fills;
  assert.deepEqual([fill.kind, fill.symbol, fill.price, fill.units], ['open', 'AAPL', 205.02, 0.0487]);
  assert.equal(state.orders.unresolved.length, 0);
}

export const journeys = [
  'desktop window drives every screen and control through its own engine',
  'HALT pressed while a restart waits for a tick leaves the restarted engine halted',
  'closing the window during a restart stops the restarted engine before the app exits',
];
export const packages = ["the packaged app carries Packdeck's fuses", 'the installed app keeps its own config and data folder in its user data folder'];
export const windowsOnly = [
  'Spec codex-cli on Windows: the npm shim is found on PATH and its JavaScript entry runs on node',
  'Real read probe: an inherited Windows ACL granting other users access stops before HTTPS',
  'Real read probe: Windows keeps the ACL-checked result file locked during the read',
  'Real read diagnostics: Windows keeps the checked trace locked during dispatch',
  'Real read diagnostics: request factory waits for the start acknowledgement',
  'Real read diagnostics: Windows checks each directory chain root first',
  'Real read diagnostics: unsafe Windows ancestors refuse either private file',
];
// The Linux sandbox has no session bus and refuses every keyring call, so these never run there. They may
// skip only for the reason the test prints for the first program the sandbox lacks, or as Linux only on
// Windows; any other reason means the sandbox or the test changed and needs a fresh decision, not a pass.
export const linuxKeyring = [
  'Linux keyring: the key-store commands write the Secret Service keyring and the engine reads every key back',
  'Linux keyring: with no Secret Service to reach, storing the Demo keys fails, prints no key and leaves nothing in the kernel keyring',
];
const keyringReason = windows => windows ? 'Linux only' : 'dbus-run-session is not installed';
// Tests that skip on Windows itself, in the root suite and in each desktop window suite.
export const windowsRoot = [
  'an update whose answer cannot be kept is still saved and answered with the error, and a keep that cannot be kept stays offered',
  'a keep whose write is refused after its file was created leaves no answer, and the offer can be answered again',
];
export const windowsDesktop = ['a saved update whose answer cannot be kept still asks for the restart that applies it'];

export function results(tap, suite, windows = process.platform === 'win32') {
  const count = key => {
    const matches = [...tap.matchAll(new RegExp(`^# ${key} (\\d+)\\s*$`, 'gm'))];
    assert.equal(matches.length, 1, key);
    return Number(matches[0][1]);
  };
  const passed = count('pass'), skipped = count('skipped');
  assert(passed > 0 && count('tests') === passed + skipped);
  for (const key of ['fail', 'cancelled', 'todo']) assert.equal(count(key), 0);
  const desktop = suite === 'installed' || suite === 'source';
  const allowed = suite === 'root' ? windows ? windowsRoot : windowsOnly : [];
  const skips = [...allowed];
  if (suite === 'root') skips.push(...linuxKeyring);
  if (desktop && windows) skips.push(...windowsDesktop);
  if (suite === 'source') skips.push(...packages);
  const rows = [...tap.matchAll(/^\s*ok \d+ - (.+?)\s*$/gm)].map(m => m[1]);
  const skippedRows = rows.filter(row => row.includes(' # SKIP')).map(row => {
    const at = row.indexOf(' # SKIP');
    return [row.slice(0, at), row.slice(at + ' # SKIP'.length).trim()];
  });
  const omitted = skippedRows.map(([name]) => name);
  assert.equal(omitted.length, skipped);
  assert(skippedRows.every(([name, reason]) => skips.includes(name) && (!linuxKeyring.includes(name) || reason === keyringReason(windows))));
  if (desktop) {
    for (const name of journeys) assert(rows.includes(name), 'required desktop journey absent');
    for (const name of packages) assert((suite === 'installed' ? rows : omitted).includes(name), 'package assertion absent');
  }
  return { passed, skipped, exceptions: omitted, ...(desktop && { journeys: suite === 'installed' ? [...journeys, ...packages] : journeys }) };
}

// Never derive a public identifier from the TAP ordinal, title or diagnostic text.
const desktopIds = new Map([
  [journeys[0], 'window'],
  ["desktop filters narrow Orders, Signals and Risk, and Plans keeps its filters while both markets are closed overnight", 'filters'],
  ["Flatten shows the resting buy's stock and order number on its Cancel row", 'flatten'],
  ["the Overview error opens the recorded failure in Activity", 'activity'],
  ["a Real window reads and saves the schedule file it is given and leaves the Demo's file alone", 'schedule'],
  ["a kept planner.json with the old 14:00 London US time is offered 09:00 New York time once", 'planner'],
  ["a saved update whose answer cannot be kept still asks for the restart that applies it", 'restart-save'],
  ["the window loads only its own panel and only the panel reaches the engine", 'panel'],
  ["an empty or bare order cap stops the engine from starting", 'order-cap'],
  ["a crashed engine is started again by Restart engine, not by the panel's polling", 'engine-restart'],
  [journeys[1], 'halt'],
  [journeys[2], 'close'],
  [packages[0], 'fuses'],
  [packages[1], 'config'],
]);
const rootIds = new Map([
  ['/work/src/orders/journal', 'journal'],
  ['/work/src/real/real', 'real'],
  ['/work/src/broker/adapters/ibkr/paper-engine', 'paper-engine'],
]);
const startupCodes = ['electron-early-exit', 'electron-signal', 'electron-missing-library', 'electron-sandbox-refused', 'electron-unknown'];
const classes = ['AssertionError', 'TypeError', 'RangeError', 'SyntaxError', 'TimeoutError', 'Error'];

// Repeat validation in the trusted supervisor: the worker can supply arbitrary JSON.
export function failureDetails(stage, details) {
  const allowed = stage === 'source' || stage === 'installed' ? desktopIds.values() : stage === 'root' ? rootIds.values() : [];
  const ids = [...allowed].filter(id => Array.isArray(details?.ids) && details.ids.includes(id));
  const allowedErrors = stage === 'source' || stage === 'installed' ? [...classes, ...startupCodes] : classes;
  const errors = allowedErrors.filter(name => Array.isArray(details?.errors) && details.errors.includes(name));
  const exit = details?.exit;
  return { ids, errors, exit: Number.isInteger(exit) && exit > 0 && exit <= 255 ? exit : 'unknown' };
}

export function failedSuite(stage, tap, exit) {
  const ids = new Set(), errors = new Set();
  for (const row of tap.split(/^not ok \d+ - /m).slice(1)) {
    const [title, ...lines] = row.split(/\r?\n/);
    ids.add(desktopIds.get(title));
    for (const line of lines) {
      if (line === '  ...' || /^ok \d+ - /.test(line)) break;
      const location = /^  location: '(\/work\/src\/[a-z/-]+)\.test\.ts:\d+:\d+'$/.exec(line);
      if (location) {
        for (const [prefix, id] of rootIds) {
          if (location[1] === prefix || location[1].startsWith(`${prefix}-`)) ids.add(id);
        }
      }
      const startup = /^  code: '(electron-[a-z-]+)'$/.exec(line);
      if (startup) errors.add(startupCodes.includes(startup[1]) ? startup[1] : 'electron-unknown');
      const name = /^  name: '([^']+)'$/.exec(line);
      if (name) errors.add(name[1]);
    }
  }
  return failureDetails(stage, { ids: [...ids], errors: [...errors], exit });
}
