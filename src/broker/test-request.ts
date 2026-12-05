// A stand-in for https.request that answers from a script, so transport tests run without a network.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

export interface Sent {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export type Answer =
  | { status: number; body?: string | Buffer; headers?: Record<string, string>; stall?: boolean }
  | 'hang'
  | 'network-error';

export function scriptedRequest(answer: (sent: Sent) => Answer) {
  const sent: Sent[] = [];
  const request = ((url: URL, options: { method: string; headers: Record<string, string> }, callback: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(body?: string): void; destroy(): void; destroyed: boolean };
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = (body?: string) => {
      const entry = { url, method: options.method, headers: options.headers, body: body ?? '' };
      sent.push(entry);
      const reply = answer(entry);
      setImmediate(() => {
        if (reply === 'hang') return;
        if (reply === 'network-error') { req.emit('error', new Error('ECONNRESET')); return; }
        const res = Object.assign(new PassThrough(), { statusCode: reply.status, headers: reply.headers ?? {} });
        callback(res);
        if (reply.stall) res.write(reply.body ?? '');
        else res.end(reply.body ?? '');
      });
    };
    return req;
  }) as unknown as typeof import('node:https').request;
  return { request, sent };
}

// A clock the test moves by hand; sleep resolves once the clock has passed its wake time.
export function manualClock(start = 0) {
  let time = start;
  const sleepers: { at: number; wake: () => void }[] = [];
  const clock = {
    now: () => time,
    sleep: (ms: number) => new Promise<void>(resolve => { sleepers.push({ at: time + ms, wake: resolve }); }),
    advance(ms: number) {
      time += ms;
      for (const sleeper of sleepers.filter(item => item.at <= time)) { sleepers.splice(sleepers.indexOf(sleeper), 1); sleeper.wake(); }
    },
    get sleeping() { return sleepers.length; },
  };
  return clock;
}
