import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// What code and settings a run trades with, stamped on each order it places so a later reader can
// tell which version of the rules made it.
export interface Provenance {
  gitHead: string | null;
  riskConfigSha256: string | null;
  plannerConfigSha256: string | null;
}

export const NO_PROVENANCE: Provenance = Object.freeze({ gitHead: null, riskConfigSha256: null, plannerConfigSha256: null });

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export function sha256OfFile(path: string): string | null {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex'); } catch { return null; }
}

// The commit checked out in the folder the code runs from. A copy outside git, or a machine without
// git, has none; local edits on top of the commit are not reflected.
export function gitHead(cwd = REPO_ROOT): string | null {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    return /^[0-9a-f]{40}$/.test(head) ? head : null;
  } catch { return null; }
}

// Hashes the exact bytes of the config files the run loaded.
export function readProvenance(riskConfigPath: string, plannerConfigPath: string): Provenance {
  return { gitHead: gitHead(), riskConfigSha256: sha256OfFile(riskConfigPath), plannerConfigSha256: sha256OfFile(plannerConfigPath) };
}
