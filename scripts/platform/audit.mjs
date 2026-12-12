import { createInterface } from 'node:readline';

// Observe the whole process tree, independently of whether an npm script catches a denial.
// Discard each trace line immediately. Only fixed reason codes leave the supervisor.
export async function audit(stream, port) {
  let witnessed = false, violation;
  for await (const line of createInterface({ input: stream })) {
    const command = line.match(/execve(?:at)?\((?:[A-Z_0-9-]+, )?"([^"\n]*)"/u)?.[1];
    if (command && /(?:^|\/)(?:codex|claude|agy|antigravity|grok|secret-tool|keyctl|kwallet-query|pass|git-credential[^/]*)$/i.test(command)) {
      violation = 'forbidden-program';
    }
    if (/\b(?:keyctl|add_key|request_key)\(/.test(line)) violation = 'credential-attempt';
    if (!/\b(?:connect|sendto|sendmsg|sendmmsg)\(/.test(line)) continue;
    if (line.includes(`sin_port=htons(${port})`) && line.includes('inet_addr("127.0.0.1")')) witnessed = true;
    for (const [, address] of line.matchAll(/(?:inet_addr\(|inet_pton\(AF_INET6, )"([^"]+)"/g)) {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || line.includes('htons(53)')) violation = 'forbidden-network';
    }
  }
  return violation ?? (witnessed ? null : 'audit-unavailable');
}
