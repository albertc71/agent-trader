import { createInterface } from 'node:readline';

// Observe the whole process tree, independently of whether an npm script catches a denial.
// Keep only incomplete socket calls until their results arrive. Only fixed reason codes leave the supervisor.
export async function audit(stream, port) {
  let started = false, witnessed = false, violation;
  const endpoints = new Set();
  const dynamic = new Set();
  const pending = new Map();
  for await (let line of createInterface({ input: stream })) {
    // strace interleaves threads even when they use identical descriptor numbers.
    const split = line.match(/^(?:\[pid\s+(\d+)\]\s+)?(?:(bind|getsockname|connect|sendto|sendmsg|sendmmsg)\(.*<unfinished \.\.\.>$|<\.\.\. (bind|getsockname|connect|sendto|sendmsg|sendmmsg) resumed>)/);
    if (split) {
      const [, tid, begin, end] = split;
      const key = `${tid}:${begin ?? end}`;
      if (begin) {
        // A denied connect may never resume; audit the destination as soon as it is visible.
        if (begin === 'bind' || begin === 'getsockname' || !/sin6?_port=/.test(line)) {
          pending.set(key, line.slice(0, -'<unfinished ...>'.length));
          continue;
        }
      } else {
        if (!pending.has(key)) continue;
        line = pending.get(key) + line.slice(split[0].length);
        pending.delete(key);
      }
    }
    const command = line.match(/execve(?:at)?\((?:[A-Z_0-9-]+, )?"([^"\n]*)"/u)?.[1];
    if (command === '/usr/bin/node' && line.includes('"scripts/platform/worker.mjs"') && / = 0$/.test(line)) started = true;
    if (command && /(?:^|\/)(?:codex|claude|agy|antigravity|grok|secret-tool|keyctl|kwallet-query|pass|git-credential[^/]*)$/i.test(command)) {
      violation = 'forbidden-program';
    }
    if (/\b(?:keyctl|add_key|request_key)\(/.test(line)) violation = 'credential-attempt';
    const call = line.match(/^(?:\[pid\s+(\d+)\]\s+)?(bind|getsockname|connect|sendto|sendmsg|sendmmsg)\((\d+)\s*,/);
    if (!call) continue;
    const [, pid, operation, fd] = call;
    const socket = `${pid}:${fd}`;
    for (const [, number, address] of line.matchAll(/sin6?_port=htons\((\d+)\), [^{}]*?(?:inet_addr\(|inet_pton\(AF_INET6, )"([^"]+)"/g)) {
      const target = Number(number);
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
      // A port-zero listener learns its actual port in getsockname. The desktop also reserves
      // debugger ports this way before launching Electron, so connect can precede its second bind.
      if (operation === 'bind' || operation === 'getsockname') {
        if (!/ = 0$/.test(line) || !local) continue;
        if (operation === 'getsockname' && !dynamic.has(socket)) continue;
        if (target === 0) dynamic.add(socket);
        else { dynamic.delete(socket); endpoints.add(target); }
        continue;
      }
      if (!witnessed && operation === 'connect' && target === port && address === '127.0.0.1') witnessed = true;
      else if (!local || !endpoints.has(target) || [53, 4001, 4002, 7496, 7497].includes(target)) violation = 'forbidden-network';
    }
  }
  if (!started) return 'launcher-unavailable';
  return violation ?? (witnessed ? null : 'audit-unavailable');
}
