// The Windows guest's evidence and audit rules (docs/platform-checks.md, "Windows 11 guest").
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { evidence } from './evidence.mjs';
import { failedSuite, journeys, linuxKeyring, packages, results, sourceOnly, windowsDesktop, windowsOnly, windowsRequests, windowsRoot } from './results.mjs';
import { auditWindows, parseEvents, readEvents } from './windows-audit.mjs';

// The guide's package rows: record the setup hash, compare the installed executable with the unpacked build,
// load the unpacked keyring binding and run the window tests against the installed executable.
test('Windows guest evidence needs the guest Node, the installer, the installed app and only the Windows skips', () => {
  const guestNode = 'v24.24.0';
  const complete = {
    stage: 'complete', boundary: 'outside denied, private loopback available', node: guestNode, npm: '11.21.3',
    guards: { passed: 3, skipped: 0, exceptions: [] }, rootInstall: true, desktopInstall: true, rootCheck: true,
    root: { passed: 985, skipped: 8, exceptions: [...windowsRoot, ...linuxKeyring] }, desktopCheck: true, electron: '45.6.1',
    dashboard: 'recorded AAPL 0.0487 at 205.02, clean shutdown and lock reuse', paper: 'confirmed stand-in',
    requests: { passed: 9, skipped: 4, exceptions: windowsRequests }, dependencies: { passed: 9, skipped: 0, exceptions: [] },
    source: { passed: 11, skipped: 3, exceptions: [...packages, ...windowsDesktop], journeys }, cleanup: true,
    distribution: true, installer: 'a'.repeat(64), executable: 'b'.repeat(64), native: 'loaded',
    installed: { passed: 12, skipped: 2, exceptions: [...sourceOnly, ...windowsDesktop], journeys: [...journeys, ...packages] },
  };
  const read = (fields, scope = 'full', code = 0) => evidence(JSON.stringify(fields), code, scope, undefined, { windows: true, node: guestNode });
  assert.deepEqual(read({ ...complete, platform: 'win32', privateText: 'not public' }), complete);
  for (const name of Object.keys(complete)) {
    const partial = { ...complete };
    delete partial[name];
    assert.equal(read(partial).result, 'failed', name);
  }
  // The source scope builds no installer, so it neither needs nor reports one.
  const { distribution, installer, executable, native, installed, ...source } = complete;
  assert.deepEqual(read(source, 'source'), source);
  // Node is the guest's own, read from outside before the run; the host's never stands in for it.
  assert.equal(read({ ...complete, node: process.version === guestNode ? 'v24.0.0' : process.version }).result, 'failed');
  assert.equal(read({ ...complete, native: 'skipped' }).result, 'failed');
  assert.equal(read({ ...complete, installer: 'A'.repeat(64) }).result, 'failed');
  // A package row skipped against the installed app, or a Linux-only skip on Windows, is not a pass.
  for (const exceptions of [[packages[0]], [windowsOnly[0]], [...windowsDesktop, packages[1]]]) {
    assert.equal(read({ ...complete, installed: { ...installed, skipped: exceptions.length, exceptions } }).result, 'failed');
  }
  assert.equal(read({ ...complete, root: { passed: 989, skipped: 1, exceptions: [windowsOnly[0]] } }).result, 'failed');
  // The Linux launcher still refuses the Windows skips.
  assert.equal(evidence(JSON.stringify(source), 0, 'source', undefined, { node: guestNode }).result, 'failed');
  assert.equal(evidence(JSON.stringify({ ...source, root: { passed: 989, skipped: 0, exceptions: [] } }), 0, 'source', undefined, { node: guestNode }).result, 'failed');
});

// The same skips as the guest's own test runner prints them: only the request tests that need a POSIX user or
// Linux displays may skip there, and the installed app may skip only the test that needs the source build.
test('the Windows request and installed suites accept only their own skips', () => {
  const tap = (passed, skippedNames) => [
    ...passed.map((name, i) => `ok ${i + 1} - ${name}`),
    ...skippedNames.map((name, i) => `ok ${passed.length + i + 1} - ${name} # SKIP reason`),
    `# tests ${passed.length + skippedNames.length}`, `# pass ${passed.length}`, `# skipped ${skippedNames.length}`, '# fail 0', '# cancelled 0', '# todo 0',
  ].join('\n');
  const others = ['a request test that runs everywhere'];
  assert.deepEqual(results(tap(others, windowsRequests), 'requests', true).exceptions, windowsRequests);
  assert.throws(() => results(tap(others, windowsRequests), 'requests', false), assert.AssertionError);
  assert.throws(() => results(tap(others, [windowsRoot[0]]), 'requests', true), assert.AssertionError);
  const installed = [...journeys, ...packages];
  assert.deepEqual(results(tap(installed, [...sourceOnly, ...windowsDesktop]), 'installed', true).exceptions, [...sourceOnly, ...windowsDesktop]);
  assert.deepEqual(results(tap(installed, sourceOnly), 'installed', false).exceptions, sourceOnly);
  assert.throws(() => results(tap([...journeys, packages[1]], [...sourceOnly, packages[0]]), 'installed', true), assert.AssertionError);
  assert.throws(() => results(tap(journeys, [...sourceOnly, ...windowsDesktop]), 'source', true), assert.AssertionError);
});

// Node's reporter writes each backslash of a Windows location twice; the failed root test still names its area.
test('a failed root test in the Windows guest names its area from its Windows location', () => {
  const tap = `not ok 1 - a journal test
  ---
  location: 'C:\\\\Users\\\\tester\\\\platform-run\\\\work\\\\src\\\\orders\\\\journal.test.ts:151:1'
  name: 'AssertionError'
  ...`;
  assert.deepEqual(failedSuite('root', tap, 1), { ids: ['journal'], errors: ['AssertionError'], exit: 1 });
  assert.deepEqual(failedSuite('root', tap.replace('orders\\\\journal', 'loop\\\\route-settings'), 1).ids, []);
});

// Values as the guest's security log writes them (see the reading in fixtures/): process numbers in
// hexadecimal in process events and in decimal elsewhere, and the connection direction as a message reference.
const ROOT = 0x1a2c, CHILD = 0x1f40, OTHER = 0x2e4, PROBE = 50123, OWN = 50200;
const hex = id => `0x${id.toString(16)}`;
const node = 'C:\\Program Files\\nodejs\\node.exe';
const entry = {
  start: { id: 4688, data: { NewProcessId: hex(ROOT), NewProcessName: node, ProcessId: hex(OTHER), CommandLine: `"${node}" "C:\\Users\\tester\\platform-run\\stage\\bootstrap.mjs"` } },
  spawn: { id: 4688, data: { NewProcessId: hex(CHILD), NewProcessName: node, ProcessId: hex(ROOT), CommandLine: `"${node}" scripts/platform/worker.mjs` } },
  foreign: { id: 4688, data: { NewProcessId: hex(CHILD), NewProcessName: 'C:\\Windows\\System32\\RuntimeBroker.exe', ProcessId: hex(OTHER), CommandLine: 'C:\\Windows\\System32\\RuntimeBroker.exe -Embedding' } },
  agent: { id: 4688, data: { NewProcessId: hex(CHILD), NewProcessName: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\codex.exe', ProcessId: hex(ROOT), CommandLine: 'codex.exe exec' } },
  shim: { id: 4688, data: { NewProcessId: hex(CHILD), NewProcessName: 'C:\\Windows\\System32\\cmd.exe', ProcessId: hex(ROOT), CommandLine: 'C:\\Windows\\system32\\cmd.exe /d /s /c "claude.cmd --version"' } },
  exitRoot: { id: 4689, data: { ProcessId: hex(ROOT), ProcessName: node, Status: '0x0' } },
  exitChild: { id: 4689, data: { ProcessId: hex(CHILD), ProcessName: node, Status: '0x0' } },
  vault: { id: 5379, data: { ClientProcessId: String(CHILD), TargetName: 'agent-trader', ReturnCode: '3221226021' } },
  bindLocal: { id: 5158, data: { ProcessId: String(CHILD), SourceAddress: '127.0.0.1', SourcePort: String(OWN), Protocol: '6' } },
  bindAny: { id: 5158, data: { ProcessId: String(CHILD), SourceAddress: '0.0.0.0', SourcePort: String(OWN), Protocol: '6' } },
  bindZero: { id: 5158, data: { ProcessId: String(CHILD), SourceAddress: '127.0.0.1', SourcePort: '0', Protocol: '6' } },
  bindBroker: { id: 5158, data: { ProcessId: String(CHILD), SourceAddress: '127.0.0.1', SourcePort: '4002', Protocol: '6' } },
  probe: { id: 5156, data: { ProcessId: String(CHILD), Direction: '%%14593', SourceAddress: '127.0.0.1', SourcePort: '61001', DestAddress: '127.0.0.1', DestPort: String(PROBE), Protocol: '6' } },
  local: { id: 5156, data: { ProcessId: String(CHILD), Direction: '%%14593', SourceAddress: '127.0.0.1', SourcePort: '61002', DestAddress: '127.0.0.1', DestPort: String(OWN), Protocol: '6' } },
  broker: { id: 5156, data: { ProcessId: String(CHILD), Direction: '%%14593', SourceAddress: '127.0.0.1', SourcePort: '61003', DestAddress: '127.0.0.1', DestPort: '4002', Protocol: '6' } },
  outside: { id: 5156, data: { ProcessId: String(CHILD), Direction: '%%14593', SourceAddress: '10.0.2.15', SourcePort: '61004', DestAddress: '192.0.2.10', DestPort: String(OWN), Protocol: '6' } },
  inbound: { id: 5156, data: { ProcessId: String(CHILD), Direction: '%%14592', SourceAddress: '127.0.0.1', SourcePort: String(OWN), DestAddress: '127.0.0.1', DestPort: '4002', Protocol: '6' } },
  garbled: { id: 4689, data: { ProcessId: '', ProcessName: node, Status: '0x0' } },
};
const kinds = Object.keys(entry);
const log = names => names.map((name, record) => ({ ...entry[name], record }));

// The same entries, as the rule reads them.
const meaning = {
  start: { type: 'start', pid: ROOT, parent: OTHER, agent: false },
  spawn: { type: 'start', pid: CHILD, parent: ROOT, agent: false },
  foreign: { type: 'start', pid: CHILD, parent: OTHER, agent: false },
  agent: { type: 'start', pid: CHILD, parent: ROOT, agent: true },
  shim: { type: 'start', pid: CHILD, parent: ROOT, agent: true },
  exitRoot: { type: 'exit', pid: ROOT },
  exitChild: { type: 'exit', pid: CHILD },
  vault: { type: 'vault', pid: CHILD },
  bindLocal: { type: 'bind', pid: CHILD, loopback: true, port: OWN },
  bindAny: { type: 'bind', pid: CHILD, loopback: false, port: OWN },
  bindZero: { type: 'bind', pid: CHILD, loopback: true, port: 0 },
  bindBroker: { type: 'bind', pid: CHILD, loopback: true, port: 4002 },
  probe: { type: 'connect', pid: CHILD, loopback: true, port: PROBE },
  local: { type: 'connect', pid: CHILD, loopback: true, port: OWN },
  broker: { type: 'connect', pid: CHILD, loopback: true, port: 4002 },
  outside: { type: 'connect', pid: CHILD, loopback: false, port: OWN },
  inbound: { type: 'accept', pid: CHILD },
  garbled: { type: 'garbled' },
};

// Worked out from the rule, apart from windows-audit.mjs: who belongs to the run is recomputed from the
// whole log before each entry, instead of being tracked as the entries go by.
function expected(names) {
  const steps = names.map(name => meaning[name]);
  const startsBefore = (at, pid) => steps.flatMap((step, i) => i < at && step.type === 'start' && step.pid === pid ? [i] : []);
  // A process belongs to the run at an entry when its newest start before that entry was the first start of
  // the run's own process, or was made by a process that belonged then, and it has not exited since.
  const member = (at, pid) => {
    const starts = startsBefore(at, pid);
    if (!starts.length) return false;
    const from = starts.at(-1);
    if (steps.slice(from + 1, at).some(step => step.type === 'exit' && step.pid === pid)) return false;
    return (pid === ROOT && starts.length === 1) || member(from, steps[from].parent);
  };
  const stop = steps.findIndex((step, i) => step.type === 'garbled' || (step.type === 'start' && member(i, step.pid)));
  const end = stop === -1 ? steps.length : stop;
  const probeAt = steps.findIndex((step, i) => i < end && step.type === 'connect' && member(i, step.pid) && step.loopback && step.port === PROBE);
  const bound = at => steps.filter((step, i) => i < at && step.type === 'bind' && member(i, step.pid) && step.loopback && step.port !== 0).map(step => step.port);
  const reasons = steps.slice(0, end).map((step, i) => {
    if (step.type === 'start' && member(i + 1, step.pid) && step.agent) return 'forbidden-program';
    if (step.type === 'vault' && member(i, step.pid)) return 'credential-attempt';
    if (step.type === 'connect' && member(i, step.pid) && i !== probeAt
      && (!step.loopback || !bound(i).includes(step.port) || [53, 4001, 4002, 7496, 7497].includes(step.port))) return 'forbidden-network';
    return null;
  });
  const first = reasons.find(reason => reason);
  if (first) return first;
  if (stop !== -1 || probeAt === -1) return 'audit-unavailable';
  return member(steps.length, ROOT) || member(steps.length, CHILD) ? 'leaked-worker' : null;
}

// Bound: every log of up to four entries drawn from the eighteen kinds above, every five-entry log that opens
// with the run's own start, and every six-entry log that opens with that start and its first child.
function* logs() {
  function* all(length) {
    if (!length) { yield []; return; }
    for (const rest of all(length - 1)) for (const name of kinds) yield [...rest, name];
  }
  for (let length = 0; length <= 4; length++) yield* all(length);
  for (const rest of all(4)) yield ['start', ...rest];
  for (const rest of all(4)) yield ['start', 'spawn', ...rest];
}

test('the Windows audit passes a log only when the run stayed on its own loopback, ran no agent, read no credentials and exited', () => {
  let cases = 0;
  for (const names of logs()) {
    assert.equal(auditWindows(log(names), ROOT, PROBE), expected(names), names.join(' '));
    cases++;
  }
  assert.equal(cases, 111_151 + 2 * 18 ** 4);
});

test('typed Windows audit examples: a clean run, each violation and a lost exit entry', () => {
  const clean = ['start', 'spawn', 'probe', 'bindLocal', 'local', 'exitChild', 'exitRoot'];
  assert.equal(auditWindows(log(clean), ROOT, PROBE), null);
  assert.equal(auditWindows(log(clean.slice(0, -1)), ROOT, PROBE), 'leaked-worker');
  assert.equal(auditWindows(log(['start', 'spawn', 'local', 'probe', 'exitChild', 'exitRoot']), ROOT, PROBE), 'forbidden-network');
  assert.equal(auditWindows(log(['start', 'spawn', 'probe', 'bindBroker', 'broker', 'exitChild', 'exitRoot']), ROOT, PROBE), 'forbidden-network');
  assert.equal(auditWindows(log(['start', 'spawn', 'probe', 'vault', 'exitChild', 'exitRoot']), ROOT, PROBE), 'credential-attempt');
  assert.equal(auditWindows(log(['start', 'shim', 'probe', 'exitChild', 'exitRoot']), ROOT, PROBE), 'forbidden-program');
  // A shim named in single quotes, after a command separator, in brackets or as a PowerShell file.
  const shimmed = line => [entry.start, { id: 4688, data: { ...entry.shim.data, CommandLine: line } }, entry.probe, entry.exitChild, entry.exitRoot]
    .map((event, record) => ({ ...event, record }));
  for (const line of [`cmd.exe /c 'claude.cmd'`, 'cmd.exe /c echo&claude.cmd', 'cmd.exe /c (codex.bat)', 'powershell.exe -File C:\\x\\agy.ps1;exit']) {
    assert.equal(auditWindows(shimmed(line), ROOT, PROBE), 'forbidden-program', line);
  }
  assert.equal(auditWindows(shimmed('cmd.exe /c type claude.cmdline'), ROOT, PROBE), null);
  // Without command-line auditing, or without the image, a process of the run cannot be checked.
  for (const missing of ['CommandLine', 'NewProcessName']) {
    for (const at of [0, 1]) {
      const events = log(['start', 'spawn', 'probe', 'exitChild', 'exitRoot']);
      events[at] = { ...events[at], data: { ...events[at].data, [missing]: '' } };
      assert.equal(auditWindows(events, ROOT, PROBE), 'audit-unavailable', `${missing} ${at}`);
    }
  }
  assert.equal(auditWindows(log(['start', 'spawn', 'spawn', 'probe', 'exitChild', 'exitRoot']), ROOT, PROBE), 'audit-unavailable');
  // A blocked connection (5157) and a listen (5154) count as a connection and a bind.
  const blocked = { id: 5157, data: { ...entry.broker.data } };
  const listen = { id: 5154, data: { ...entry.bindLocal.data } };
  assert.equal(auditWindows([...log(['start', 'spawn', 'probe']), blocked], ROOT, PROBE), 'forbidden-network');
  assert.equal(auditWindows([...log(['start', 'spawn', 'probe']), listen, ...log(['local', 'exitChild', 'exitRoot'])], ROOT, PROBE), null);
});

test('event XML reads into numbered entries in record order and refuses an entry without its numbers', () => {
  const xml = `<Events>
<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><EventID>4689</EventID><EventRecordID>9</EventRecordID></System><EventData><Data Name='ProcessId'>0x1a2c</Data><Data Name='ProcessName'>C:\\Program Files\\nodejs\\node.exe</Data></EventData></Event>
<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event"><System><EventID>4688</EventID><EventRecordID>8</EventRecordID></System><EventData><Data Name="NewProcessId">0x1a2c</Data><Data Name="CommandLine">a &amp; "b" &lt;c&gt;</Data><Data Name="TokenElevationType"/></EventData></Event>
</Events>`;
  assert.deepEqual(parseEvents(xml), [
    { id: 4688, record: 8, data: { NewProcessId: '0x1a2c', CommandLine: 'a & "b" <c>', TokenElevationType: '' } },
    { id: 4689, record: 9, data: { ProcessId: '0x1a2c', ProcessName: 'C:\\Program Files\\nodejs\\node.exe' } },
  ]);
  assert.throws(() => parseEvents(xml.replace('<EventRecordID>9</EventRecordID>', '')), /unreadable event/);
});

// A reading from the Windows 11 guest. A scheduled task ran a Node script as the test user: it made the
// boundary check's probe connection (refused), a private loopback connection, and started whoami, cmd and
// PowerShell. A second task's PowerShell then looked up a Credential Manager entry that did not exist.
// The guest's own agent and services ran around both.
test('a real guest reading passes the clean run, flags the credential lookup and each edit that breaks the rule', () => {
  const reading = fs.readFileSync(new URL('./fixtures/windows-security-events.xml', import.meta.url), 'utf8');
  const events = parseEvents(reading);
  assert.equal(events.length, 64);
  // Read in pieces, as a long run's export is, the reading gives the same entries.
  for (const piece of [4096, 16384, 1 << 20]) assert.deepEqual(readEvents(Buffer.from(reading), piece), events);
  assert.throws(() => readEvents(Buffer.from(reading), 64), /unreadable event/);
  const [script, lookup, probe] = [7880, 7368, 50123];
  assert.equal(auditWindows(events, script, probe), null);
  assert.equal(auditWindows(events, lookup, probe), 'credential-attempt');
  // The probe connection is the only loopback destination the run did not bind itself.
  assert.equal(auditWindows(events, script, probe + 1), 'forbidden-network');
  assert.equal(auditWindows(events, 4, probe), 'audit-unavailable');
  const edited = (record, change) => events.map(event => event.record === record ? { ...event, data: { ...event.data, ...change } } : event);
  assert.equal(auditWindows(edited(1597, { DestPort: '4002' }), script, probe), 'forbidden-network');
  assert.equal(auditWindows(edited(1601, { NewProcessName: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.exe' }), script, probe), 'forbidden-program');
  assert.equal(auditWindows(events.filter(event => event.record !== 1607), script, probe), 'leaked-worker');
});
