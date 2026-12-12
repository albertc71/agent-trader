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

const journeys = [
  'desktop window drives every screen and control through its own engine',
  'HALT pressed while a restart waits for a tick leaves the restarted engine halted',
  'closing the window during a restart stops the restarted engine before the app exits',
];
const packages = ["the packaged app carries Packdeck's fuses", 'the installed app keeps its own config and data folder in its user data folder'];
const windowsOnly = [
  'Spec codex-cli on Windows: the npm shim is found on PATH and its JavaScript entry runs on node',
  'Real read probe: an inherited Windows ACL granting other users access stops before HTTPS',
  'Real read probe: Windows keeps the ACL-checked result file locked during the read',
  'Real read diagnostics: Windows keeps the checked trace locked during dispatch',
  'Real read diagnostics: request factory waits for the start acknowledgement',
  'Real read diagnostics: Windows checks each directory chain root first',
  'Real read diagnostics: unsafe Windows ancestors refuse either private file',
];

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
  const allowed = suite === 'root' ? windows ? [
    'an update whose answer cannot be kept is still saved and answered with the error, and a keep that cannot be kept stays offered',
    'a keep whose write is refused after its file was created leaves no answer, and the offer can be answered again',
  ] : windowsOnly : [];
  const skips = [...allowed];
  if (desktop && windows) skips.push('a saved update whose answer cannot be kept still asks for the restart that applies it');
  if (suite === 'source') skips.push(...packages);
  const rows = [...tap.matchAll(/^\s*ok \d+ - (.+?)\s*$/gm)].map(m => m[1]);
  const omitted = rows.filter(row => row.includes(' # SKIP')).map(row => row.split(' # SKIP')[0]);
  assert.equal(omitted.length, skipped);
  assert(omitted.every(name => skips.includes(name)));
  if (desktop) {
    for (const name of journeys) assert(rows.includes(name), 'required desktop journey absent');
    for (const name of packages) assert((suite === 'installed' ? rows : omitted).includes(name), 'package assertion absent');
  }
  return { passed, skipped, platformExceptions: omitted.filter(name => !packages.includes(name)).length,
    packageUnavailable: omitted.filter(name => packages.includes(name)).length };
}
