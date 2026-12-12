import { readRecordedAccount } from './recorded-read.ts';
import type { RecordedEvent } from './recorded-read.ts';

export interface RecordedReadInput {
  account: string;
  request: { reqId: number; required: readonly { tag: string; currency: string }[] };
  events: readonly RecordedEvent[];
}

// Recorded inputs cannot establish paper identity or authorize a broker connection.
export function createRecordedReadOnly(input: RecordedReadInput) {
  return Object.freeze({
    readAccount: () => readRecordedAccount(input.events, input.account, input.request),
  });
}
