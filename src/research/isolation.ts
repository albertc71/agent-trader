// The research plane runs only where it cannot reach a broker Write key or the live order journal:
// in a linked git worktree, with no eToro key in its environment and no order journal in its data
// folder. Its code imports nothing that reads broker keys or sends orders (isolation.test.ts walks
// the imports); this check covers what the code cannot: where it was started.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface IsolationFacts {
  // `git rev-parse --git-dir` and `--git-common-dir`, resolved; they differ only in a linked worktree.
  gitDir: string | null;
  gitCommonDir: string | null;
  env: Record<string, string | undefined>;
  dataDir: string;
}

export class IsolationError extends Error {}

export function isolationProblems(facts: IsolationFacts): string[] {
  const problems: string[] = [];
  if (!facts.gitDir || !facts.gitCommonDir) problems.push('this folder is not a git checkout');
  else if (resolve(facts.gitDir).toLowerCase() === resolve(facts.gitCommonDir).toLowerCase()) problems.push('this is the main checkout; research runs only in a linked worktree (git worktree add)');
  const keyed = Object.keys(facts.env).filter(name => /^ETORO/i.test(name) && facts.env[name]);
  if (keyed.length > 0) problems.push(`the environment holds ${keyed.join(', ')}`);
  if (existsSync(resolve(facts.dataDir, 'orders.sqlite'))) problems.push(`${resolve(facts.dataDir, 'orders.sqlite')} exists; the live order journal stays out of the research worktree`);
  return problems;
}

export function assertIsolated(facts: IsolationFacts): void {
  const problems = isolationProblems(facts);
  if (problems.length > 0) throw new IsolationError(`Research refused: ${problems.join('; ')}`);
}

// The modules no research module may reach through its imports: the broker Write-key reader, the
// live broker adapter, order placement, the trading loop and the risk engine that gates orders.
export const FORBIDDEN_MODULES: readonly RegExp[] = Object.freeze([
  /^src\/secrets\.ts$/,
  /^src\/broker\/adapters\/etoro\/broker\.ts$/,
  /^src\/orders\//,
  /^src\/loop\//,
  /^src\/risk\/engine\.ts$/,
]);
