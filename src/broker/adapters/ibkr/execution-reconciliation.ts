export interface RecordedOrderBinding {
  account: string;
  lotId: string;
  clientId: number;
  orderId: number;
  permId: number;
  contractId: number;
  side: 'BOT' | 'SLD';
}

export interface RecordedExecution {
  account: string;
  clientId: number;
  orderId: number;
  permId: number;
  contractId: number;
  execId: string;
  side: 'BOT' | 'SLD';
  shares: number;
  // The economics are part of what is trusted: the same execution id with other price, time or commission is a correction.
  price?: number;
  at?: string;
  commission?: number | null;
  commissionCurrency?: string | null;
}

export interface RecordedLot {
  lotId: string;
  contractId: number;
  bought: number;
  sold: number;
  remaining: number;
}

export const executionIdentity = (execution: RecordedExecution): string => JSON.stringify([execution.account, execution.clientId, execution.orderId, execution.permId, execution.contractId, execution.side, execution.shares]);

// The same execution read again has to carry the same price and time, and the same commission once one was
// reported. A read with no commission yet is a fee still pending, not a correction; a different commission,
// or any non-finite figure, is refused.
export function sameEconomics(trusted: RecordedExecution, seen: RecordedExecution): boolean {
  if (trusted.price !== seen.price || trusted.at !== seen.at) return false;
  if (seen.commission === null || seen.commission === undefined) return true;
  return Number.isFinite(seen.commission) && trusted.commission === seen.commission && trusted.commissionCurrency === seen.commissionCurrency;
}

function orderKey(clientId: number, orderId: number): string {
  if (!Number.isSafeInteger(clientId) || clientId < 0 || !Number.isSafeInteger(orderId) || orderId < 0) throw new Error('Invalid recorded order identity');
  return `${clientId}:${orderId}`;
}

// This offline projection does not authorize a sale: the caller must supply journal-backed bindings
// and durable execution baselines, and establish account identity, completeness and protection state.
export function projectRecordedLots(account: string, bindings: readonly RecordedOrderBinding[], executions: readonly RecordedExecution[], trustedExecutions: readonly RecordedExecution[]): RecordedLot[] {
  if (!account || account.trim() !== account || account.includes(',')) throw new Error('Invalid recorded account');
  const orders = new Map<string, RecordedOrderBinding>();
  const permanentOrders = new Set<number>();
  const lots = new Map<string, RecordedLot>();
  for (const binding of bindings) {
    const key = orderKey(binding.clientId, binding.orderId);
    if (binding.account !== account || !binding.lotId || !Number.isSafeInteger(binding.permId) || binding.permId <= 0 || !Number.isSafeInteger(binding.contractId) || binding.contractId <= 0 ||
        (binding.side !== 'BOT' && binding.side !== 'SLD') || orders.has(key) || permanentOrders.has(binding.permId)) throw new Error('Invalid recorded order binding');
    const existing = lots.get(binding.lotId);
    if (existing && existing.contractId !== binding.contractId) throw new Error('Recorded lot contract mismatch');
    if (!existing) lots.set(binding.lotId, { lotId: binding.lotId, contractId: binding.contractId, bought: 0, sold: 0, remaining: 0 });
    orders.set(key, binding);
    permanentOrders.add(binding.permId);
  }
  const signatureOf = executionIdentity;
  const trusted = new Map<string, string>();
  const trustedRows = new Map<string, RecordedExecution>();
  const trustedFamilies = new Map<string, string>();
  for (const execution of trustedExecutions) {
    const signature = signatureOf(execution);
    const family = /^(.+)\.(\d+)$/.exec(execution.execId);
    if (!family || (trusted.has(execution.execId) && trusted.get(execution.execId) !== signature) ||
        (trustedFamilies.has(family[1]) && trustedFamilies.get(family[1]) !== execution.execId)) throw new Error('Conflicting trusted execution');
    trusted.set(execution.execId, signature);
    trustedRows.set(execution.execId, execution);
    trustedFamilies.set(family[1], execution.execId);
  }
  const seen = new Map<string, string>();
  const seenRows = new Map<string, RecordedExecution>();
  const families = new Map<string, string>();
  for (const execution of executions) {
    if (execution.account !== account) throw new Error('Recorded execution account mismatch');
    const key = orderKey(execution.clientId, execution.orderId);
    const binding = orders.get(key);
    const family = /^(.+)\.(\d+)$/.exec(execution.execId);
    if (!family || !Number.isSafeInteger(execution.permId) || execution.permId <= 0 || !Number.isSafeInteger(execution.contractId) || execution.contractId <= 0 ||
        (execution.side !== 'BOT' && execution.side !== 'SLD') ||
        !Number.isSafeInteger(execution.shares) || execution.shares <= 0 ||
        (execution.price !== undefined && !(Number.isFinite(execution.price) && execution.price > 0)) ||
        (execution.commission !== undefined && execution.commission !== null && !Number.isFinite(execution.commission)) ||
        (binding && (execution.permId !== binding.permId || execution.contractId !== binding.contractId || execution.side !== binding.side))) throw new Error('Invalid recorded execution');
    const signature = signatureOf(execution);
    const previous = seen.get(execution.execId);
    if (previous !== undefined) {
      if (previous !== signature) throw new Error('Conflicting recorded execution');
      // A repeat is dropped only when it is the same row, price, time and commission included.
      const first = seenRows.get(execution.execId)!;
      if (first.price !== execution.price || first.at !== execution.at || (first.commission ?? null) !== (execution.commission ?? null) || (first.commissionCurrency ?? null) !== (execution.commissionCurrency ?? null)) throw new Error('Conflicting recorded execution');
      continue;
    }
    if (families.has(family[1])) throw new Error('Recorded execution correction needs reconciliation');
    seen.set(execution.execId, signature);
    seenRows.set(execution.execId, execution);
    families.set(family[1], execution.execId);
    if (!binding) {
      if (permanentOrders.has(execution.permId)) throw new Error('Recorded permanent order identity conflict');
      continue;
    }
    if (trusted.get(execution.execId) !== signature) throw new Error('Recorded execution lacks trusted baseline');
    if (!sameEconomics(trustedRows.get(execution.execId)!, execution)) throw new Error('Recorded execution economics differ from the trusted baseline');
    const lot = lots.get(binding.lotId)!;
    if (binding.side === 'BOT') lot.bought += execution.shares;
    else lot.sold += execution.shares;
    if (!Number.isSafeInteger(lot.bought) || !Number.isSafeInteger(lot.sold)) throw new Error('Recorded lot quantity overflow');
  }
  for (const [execId, signature] of trusted) {
    if (seen.get(execId) !== signature) throw new Error('Incomplete recorded execution replay');
  }
  for (const lot of lots.values()) {
    if (lot.sold > lot.bought) throw new Error('Recorded lot sells exceed buys');
    lot.remaining = lot.bought - lot.sold;
  }
  return [...lots.values()];
}
