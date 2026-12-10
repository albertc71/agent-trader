export interface RecordedAccountSummary {
  tag: string;
  value: string;
  currency: string;
}

export interface RecordedPosition {
  contractId: number;
  units: number;
  averageCost: number;
}

export interface RecordedAccountRead {
  summary: RecordedAccountSummary[];
  positions: RecordedPosition[];
}

export type RecordedEvent =
  | { type: 'managedAccounts'; accountsList: string }
  | { type: 'accountSummary'; reqId: number; account: string; tag: string; value: string; currency: string }
  | { type: 'accountSummaryEnd'; reqId: number }
  | { type: 'position'; account: string; contract: { conId: number }; pos: number; avgCost: number }
  | { type: 'positionEnd' };

// This parser consumes local recordings only; matching an account here does not establish paper identity.
export function readRecordedAccount(events: readonly RecordedEvent[], expectedAccount: string, request: { reqId: number; required: readonly { tag: string; currency: string }[] }): RecordedAccountRead {
  if (!expectedAccount || expectedAccount.trim() !== expectedAccount || expectedAccount.includes(',')) throw new Error('Invalid expected account');
  if (!Number.isSafeInteger(request.reqId) || request.reqId < 0 || request.required.length === 0 || request.required.some(field => !field.tag || !field.currency)) throw new Error('Invalid recorded summary request');
  let accountsConfirmed = false;
  let summaryEnded = false;
  let positionsEnded = false;
  const summary: RecordedAccountSummary[] = [];
  const positions: RecordedPosition[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'managedAccounts': {
        const accounts = event.accountsList.split(',').map(value => value.trim()).filter(Boolean);
        if (accountsConfirmed || accounts.length !== 1 || accounts[0] !== expectedAccount) throw new Error('Recorded account mismatch');
        accountsConfirmed = true;
        break;
      }
      case 'accountSummary':
        if (!accountsConfirmed || event.account !== expectedAccount || summaryEnded || !Number.isSafeInteger(event.reqId) || event.reqId < 0 ||
            event.reqId !== request.reqId || !event.tag || typeof event.value !== 'string' || typeof event.currency !== 'string') {
          throw new Error('Invalid recorded account summary');
        }
        summary.push({ tag: event.tag, value: event.value, currency: event.currency });
        break;
      case 'accountSummaryEnd':
        if (!accountsConfirmed || summaryEnded || event.reqId !== request.reqId) throw new Error('Invalid recorded summary completion');
        summaryEnded = true;
        break;
      case 'position':
        if (!accountsConfirmed || positionsEnded || event.account !== expectedAccount || !event.contract || !Number.isSafeInteger(event.contract.conId) || event.contract.conId <= 0 ||
            !Number.isFinite(event.pos) || !Number.isFinite(event.avgCost)) throw new Error('Invalid recorded position');
        positions.push({ contractId: event.contract.conId, units: event.pos, averageCost: event.avgCost });
        break;
      case 'positionEnd':
        if (!accountsConfirmed || positionsEnded) throw new Error('Invalid recorded position completion');
        positionsEnded = true;
        break;
      default:
        throw new Error('Unknown recorded event');
    }
  }
  if (!accountsConfirmed || !summaryEnded || !positionsEnded || request.required.some(field => summary.filter(row => row.tag === field.tag && row.currency === field.currency).length !== 1)) throw new Error('Incomplete recorded account read');
  return { summary, positions };
}
