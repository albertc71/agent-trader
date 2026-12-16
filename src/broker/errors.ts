// What a send to any venue can end in, as the order journal reads it: nothing sent, an answer
// outside 2xx, or no usable answer at all. venue names who answered, for messages only.

// Refused before anything reached the network, so no order can exist from this request.
export class NotSentError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NotSentError';
  }
}

// A venue's error code is kept only when it is letters alone, as eToro's are (InvalidLimitRate);
// one with digits, spaces or punctuation could be request text the venue echoed back.
const SAFE_CODE = /^[A-Za-z]{1,64}$/;

// The venue answered with a status outside 2xx. Only some statuses prove the request was not
// carried out; see refusedBeforeExecution. Of the answer's body it keeps only the venue's error code,
// and only a safe one: a venue's error body can echo the request, keys included, and what this
// error holds is printed and saved.
export class BrokerStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  readonly code: string | null;
  constructor(status: number, retryAfterMs: number | null, venue = 'The broker', code: unknown = null) {
    super(`${venue} answered HTTP ${status}`);
    this.name = 'BrokerStatusError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.code = typeof code === 'string' && SAFE_CODE.test(code) ? code : null;
  }

  // What the Demo probe prints and the order journal saves for this answer.
  get diagnostic(): string {
    return this.code === null ? `HTTP ${this.status}` : `HTTP ${this.status} ${this.code}`;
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
  // The order number the venue was asked to use, when the adapter chose it before sending, so the journal can
  // keep it and look the order up later instead of holding an unknown order it can never find.
  readonly orderId: number | null;
  constructor(reason: string, venue = 'Broker', orderId: number | null = null) {
    super(`${venue} request unconfirmed: ${reason}`);
    this.name = 'BrokerUnconfirmedError';
    this.orderId = orderId;
  }
}
