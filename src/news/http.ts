import https from 'node:https';

// A JSON GET for the news feeds. It reaches only the hosts it is built for, so a feed's key cannot
// be sent anywhere else, gives up after 10 seconds and refuses answers over 4 MB unless it is built
// with a larger limit.

export const NEWS_DEADLINE_MS = 10_000;
export const NEWS_MAX_BYTES = 4 * 1_048_576;

export class FeedStatusError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`HTTP ${status} ${detail}`.trim());
    this.name = 'FeedStatusError';
    this.status = status;
  }
}

export type GetJson = (url: URL, headers: Record<string, string>) => Promise<unknown>;
export type GetText = (url: URL, headers: Record<string, string>) => Promise<string>;

interface GetterOptions { hosts: readonly string[]; request?: typeof https.request; deadlineMs?: number; maxBytes?: number }

export function createJsonGetter(options: GetterOptions): GetJson {
  const get = createGetter(options, 'application/json');
  return async (url, headers) => {
    const text = await get(url, headers);
    try { return JSON.parse(text); } catch { throw new Error('answer is not JSON'); }
  };
}

// For documents that are not JSON, such as an SEC filing's XML.
export function createTextGetter(options: GetterOptions): GetText {
  return createGetter(options, 'application/xml, text/xml, text/plain');
}

function createGetter({ hosts, request = https.request, deadlineMs = NEWS_DEADLINE_MS, maxBytes = NEWS_MAX_BYTES }: GetterOptions, accept: string): GetText {
  return (url, headers) => new Promise((resolve, reject) => {
    if (url.protocol !== 'https:' || !hosts.includes(url.hostname)) { reject(new Error(`Host not allowed: ${url.hostname}`)); return; }
    let settled = false;
    let req: ReturnType<typeof https.request> | undefined;
    const finish = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { req?.destroy(); reject(error); } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error('no answer within the deadline')), deadlineMs);
    try {
      req = request(url, { method: 'GET', headers: { accept, ...headers } }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) { res.destroy(); finish(new Error(`answer larger than ${maxBytes / 1_048_576} MB`)); return; }
          chunks.push(chunk);
        });
        res.on('error', () => finish(new Error('answer interrupted')));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) { finish(new FeedStatusError(status, text.slice(0, 200))); return; }
          finish(null, text);
        });
      });
      req.on('error', () => finish(new Error('connection failed')));
      req.end();
    } catch {
      finish(new Error('request could not start'));
    }
  });
}
