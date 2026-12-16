// The Windows counterpart of audit.mjs: the guest's own security log, read after the run, stands in for
// strace. Process creation and exit (4688, 4689) give the run's process tree; the filtering platform's
// listen, bind and connection events (5154, 5158, 5156, 5157) its network use; 5379 each read of
// Credential Manager. Only fixed reason codes leave this module, never a path, address or name.
const local = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const forbiddenPorts = new Set([53, 4001, 4002, 7496, 7497]);
const programs = /^(?:codex|claude|agy|antigravity|grok|secret-tool|keyctl|kwallet-query|pass|git-credential.*|cmdkey|vaultcmd)$/i;
// npm installs a command line tool on Windows as a .cmd shim that cmd.exe runs, so a forbidden program can
// appear as a script on the command line rather than as the process's own image.
const scripts = /(?:^|[\\/"'\s&|<>(),;=^])([^\\/"'\s&|<>(),;=^]+)\.(?:cmd|bat|ps1)(?![\w.-])/gi;
const outbound = '%%14593';

// Process numbers are hexadecimal in process events and decimal in network and credential events.
const pid = value => {
  if (!/^(?:0x[0-9a-f]+|\d+)$/i.test(value ?? '')) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
};
const port = value => {
  if (!/^\d+$/.test(value ?? '')) return null;
  const number = Number(value);
  return number <= 65535 ? number : null;
};
const program = path => (path ?? '').split(/[\\/]/).at(-1).replace(/\.(?:exe|com)$/i, '');

// Event XML as Get-WinEvent's ToXml() or wevtutil writes it: one <Event> per record, its fields as
// <Data Name='...'>value</Data>.
export function parseEvents(xml) {
  const events = [];
  for (const [block] of xml.matchAll(/<Event[\s>][\s\S]*?<\/Event>/g)) {
    const id = Number(block.match(/<EventID[^>]*>(\d+)<\/EventID>/)?.[1]);
    const record = Number(block.match(/<EventRecordID>(\d+)<\/EventRecordID>/)?.[1]);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(record)) throw new Error('unreadable event');
    const data = {};
    for (const [, name, value] of block.matchAll(/<Data Name=(?:'|")([A-Za-z]+)(?:'|")(?:\/>|>([^<]*)<\/Data>)/g)) {
      data[name] = (value ?? '').replace(/&lt;|&gt;|&quot;|&apos;|&amp;/g, entity => ({ '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' })[entity]);
    }
    events.push({ id, record, data });
  }
  return events.sort((a, b) => a.record - b.record);
}

// A long run's export can be longer than the longest string V8 holds, so it is read in pieces that each end
// with a whole event. Values are escaped in the XML, so the closing tag never appears inside one.
export function readEvents(buffer, piece = 64 * 1024 * 1024) {
  const close = Buffer.from('</Event>');
  const events = [];
  for (let at = 0; at < buffer.length;) {
    let end = buffer.length;
    if (end - at > piece) {
      const found = buffer.lastIndexOf(close, at + piece - close.length);
      if (found < at) throw new Error('unreadable event');
      end = found + close.length;
    }
    for (const event of parseEvents(buffer.subarray(at, end).toString('utf8'))) events.push(event);
    at = end;
  }
  return events.sort((a, b) => a.record - b.record);
}

// root is the process the scheduled task started; probe is the outside listener's port, which the worker's
// boundary check connects to once and must find refused. Returns null or one fixed reason code: the first
// violation in log order; otherwise audit-unavailable when the root never started, the probe connection is
// missing or an entry cannot be read; otherwise leaked-worker when a process of the run is still alive.
// Reading stops at an unreadable entry, and at the start of a process the run already holds, which only
// a lost exit entry explains: past either, the tree is no longer known.
export function auditWindows(events, root, probe) {
  const tree = new Set();
  const endpoints = new Set();
  let started = false, witnessed = false, violation = null;
  const flag = reason => { violation ??= reason; };
  const unreadable = () => violation ?? 'audit-unavailable';
  for (const { id, data } of events) {
    if (id === 4688) {
      const child = pid(data.NewProcessId), parent = pid(data.ProcessId);
      if (child === null || parent === null || tree.has(child)) return unreadable();
      if (child === root && !started) started = true;
      else if (!tree.has(parent)) continue;
      // Both are always present once command-line auditing is on; without them the checks below see nothing.
      if (!data.NewProcessName || !data.CommandLine) return unreadable();
      tree.add(child);
      if (programs.test(program(data.NewProcessName))) flag('forbidden-program');
      for (const [, name] of (data.CommandLine ?? '').matchAll(scripts)) if (programs.test(name)) flag('forbidden-program');
      continue;
    }
    if (id === 4689) {
      const exited = pid(data.ProcessId);
      if (exited === null) return unreadable();
      tree.delete(exited);
      continue;
    }
    const owner = pid(data.ProcessID ?? data.ProcessId ?? data.ClientProcessId);
    if (owner === null) return unreadable();
    if (!tree.has(owner)) continue;
    if (id === 5379) { flag('credential-attempt'); continue; }
    if (id === 5154 || id === 5158) {
      const bound = port(data.SourcePort);
      if (bound === null) return unreadable();
      if (local.has(data.SourceAddress) && bound !== 0) endpoints.add(bound);
      continue;
    }
    if ((id === 5156 || id === 5157) && data.Direction === outbound) {
      const target = port(data.DestPort);
      if (target === null) return unreadable();
      if (!witnessed && target === probe && data.DestAddress === '127.0.0.1') witnessed = true;
      else if (!local.has(data.DestAddress) || !endpoints.has(target) || forbiddenPorts.has(target)) flag('forbidden-network');
    }
  }
  if (violation) return violation;
  if (!started || !witnessed) return 'audit-unavailable';
  return tree.size ? 'leaked-worker' : null;
}
