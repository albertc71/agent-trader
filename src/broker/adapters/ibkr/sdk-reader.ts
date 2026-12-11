import type { IbGateway } from './gateway.ts';

// The read-only surface of a Gateway for a later one-shot read: it names no order, cancel, what-if or
// connect method, so code holding it cannot send anything.
export type ReadOnlyGateway = Pick<IbGateway, 'managedAccounts' | 'accountSummary' | 'positions' | 'openOrderStatuses' | 'completedOrders' | 'executions'>;

export interface PaperSummary {
  account: string;
  cashDollars: number | null;
  positions: { conId: number; units: number }[];
  workingOrders: number;
  completedOrders: number;
  executions: number;
}

// One pass over the account: what it holds, what works and what has happened. A reading that fails ends
// the pass; nothing is guessed, and nothing here loops.
export async function readPaperSummary(gateway: ReadOnlyGateway, expectedAccount: string): Promise<PaperSummary> {
  const account = await gateway.managedAccounts();
  if (account !== expectedAccount) throw new Error('Gateway does not name the expected paper account');
  const cash = (await gateway.accountSummary(['TotalCashValue'])).filter(row => row.tag === 'TotalCashValue' && row.currency === 'USD');
  const dollars = cash.length === 1 && cash[0].value.trim() !== '' ? Number(cash[0].value) : NaN;
  const positions = (await gateway.positions()).filter(row => row.pos !== 0).map(row => ({ conId: row.conId, units: row.pos }));
  const working = await gateway.openOrderStatuses();
  const completed = await gateway.completedOrders();
  const executions = await gateway.executions();
  return { account, cashDollars: Number.isFinite(dollars) ? dollars : null, positions, workingOrders: working.length, completedOrders: completed.length, executions: executions.length };
}
