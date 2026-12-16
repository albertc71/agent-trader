// Which account's order journal measures each ladder stage, and reading it: paper is judged on Demo
// fills, pilot and scale on Real ones, so a strategy trading real money is never moved by Demo results.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { storeOwner } from '../environment.ts';
import type { Environment } from '../environment.ts';
import { openJournal } from '../orders/journal.ts';
import type { FillRow } from '../orders/journal.ts';
import { LADDER_RULES, parityDays } from './ladder.ts';
import type { ParityDay, Stage } from './ladder.ts';
import type { ParityReport } from './parity.ts';

// Each account's engine folder.
export type AccountFolders = Readonly<Record<Environment, string>>;

export function evidenceAccount(stage: Exclude<Stage, 'none'>): Environment {
  return stage === 'paper' ? 'demo' : 'real';
}

// The fills in the account's own journal. A missing file is refused rather than created: an empty,
// unstamped journal left in the Real folder would be taken for Demo's and stop the Real engine.
export function accountFills(folders: AccountFolders, account: Environment): FillRow[] {
  const path = join(folders[account], 'orders.sqlite');
  const label = account === 'demo' ? 'Demo' : 'Real';
  if (!existsSync(path)) throw new Error(`there is no ${label} order journal at ${path}`);
  if (storeOwner(path) !== account) throw new Error(`${path} is not the ${label} account's order journal`);
  const journal = openJournal(path, undefined, { recoverSaved: false });
  try { return journal.fills(1_000_000); } finally { journal.close(); }
}

// The parity days that judge a strategy at `stage`, replayed from that stage's account alone.
export function stageDays(stage: Exclude<Stage, 'none'>, folders: AccountFolders, replay: (fills: FillRow[]) => ParityReport, tradingDays: readonly string[]): ParityDay[] {
  return parityDays(replay(accountFills(folders, evidenceAccount(stage))), tradingDays, '0000-00-00', LADDER_RULES.toleranceBps);
}
