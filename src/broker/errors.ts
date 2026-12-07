// What a send to any venue can end in, as the order journal reads it: nothing sent, an answer
// outside 2xx, or no usable answer at all. venue names who answered, for messages only.

// Refused before anything reached the network, so no order can exist from this request.
export class NotSentError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NotSentError';
  }
}

// The venue answered with a status outside 2xx. Only some statuses prove the request was not
// carried out; see refusedBeforeExecution. It keeps no text from the answer's body: a venue's error
// body can echo the request, keys included, and what this error holds is printed and saved.
export class BrokerStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null, venue = 'The broker') {
    super(`${venue} answered HTTP ${status}`);
    this.name = 'BrokerStatusError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// A 4xx answer is a client error the venue raises before acting on the request, so no order
// exists. 408 (timeout) and 409 (conflict) can follow work already started, and a 3xx or 5xx says
// nothing about what the venue did, so those leave the outcome unknown.
export function refusedBeforeExecution(error: unknown): boolean {
  return error instanceof BrokerStatusError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409;
}

// No usable answer arrived (timeout, network failure, oversized or unreadable body), so whether
// the venue carried out the request is unknown.
export class BrokerUnconfirmedError extends Error {
  constructor(reason: string, venue = 'Broker') {
    super(`${venue} request unconfirmed: ${reason}`);
    this.name = 'BrokerUnconfirmedError';
  }
}
