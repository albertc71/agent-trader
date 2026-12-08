// A PreToolUse hook for coding agents in a research worktree: it refuses an Edit, Write, MultiEdit
// or NotebookEdit aimed at the signed registry and ladder, the lab journal, the risk and ops limits,
// or a dotenv file. A research worktree is one holding a .research-worktree file, which
// `npm run research` writes once its isolation checks pass; anywhere else every call passes, so
// development work can still edit these files. It is defence in depth, not a safety
// boundary: a shell command, a script or another tool can still change these files. What protects
// them is their own signatures and hash chains, and the broker keys staying in Credential Manager.
// Exit code 2 tells the agent the call was refused and shows it the reason on stderr.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PROTECTED = [
  [/(^|\/)registry\/(approved|ladder)\.json$/, 'the signed registry and ladder change only through npm run lab'],
  [/(^|\/)journal\/[^/]+\.json$/, 'the lab journal is append-only and written only by the lab'],
  [/(^|\/)config\/(risk|ops)\.json$/, 'risk and ops limits are the operator\'s to change'],
  [/(^|\/)\.env(\.[^/]*)?$/, 'secrets live in Credential Manager, never in dotenv files'],
];

// Windows paths arrive with backslashes, any letter case and sometimes a ./ or ../ segment.
function refusal(path) {
  if (typeof path !== 'string' || path === '') return null;
  const parts = [];
  for (const part of path.replace(/\\/g, '/').toLowerCase().split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.' && part !== '') parts.push(part);
  }
  const normal = parts.join('/');
  for (const [rule, why] of PROTECTED) if (rule.test(normal)) return why;
  return null;
}

const marked = dir => typeof dir === 'string' && dir !== '' && existsSync(join(dir, '.research-worktree'));
const projectDir = process.env.CLAUDE_PROJECT_DIR;

let call;
try { call = JSON.parse(readFileSync(0, 'utf8')); } catch {
  if (projectDir && !marked(projectDir)) process.exit(0);
  process.stderr.write('guard: the hook input was not JSON, so the call is refused\n');
  process.exit(2);
}
if (!marked(projectDir || call?.cwd)) process.exit(0);
const input = call?.tool_input ?? {};
for (const path of [input.file_path, input.notebook_path, input.path]) {
  const why = refusal(path);
  if (why) {
    process.stderr.write(`guard: ${path} is protected: ${why}\n`);
    process.exit(2);
  }
}