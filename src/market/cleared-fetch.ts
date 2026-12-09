import { FeedClearanceError, requireClearance } from './clearance.ts';
import type { FeedDataset } from './clearance.ts';

export function clearedFetch(options: {
  provider: string;
  accountType: string;
  accountEvidence: string;
  credential: { kind: 'api-key' | 'bearer'; key: string };
  datasets: readonly FeedDataset[];
  fetch?: typeof fetch;
}): typeof fetch {
  const send = options.fetch ?? fetch;
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') throw new FeedClearanceError('Licensed model request must use POST');
    const { kind, key } = options.credential;
    const keyMatches = kind === 'api-key'
      ? request.headers.get('x-api-key') === key && !request.headers.has('authorization')
      : request.headers.get('authorization') === `Bearer ${key}` && !request.headers.has('x-api-key');
    if (!keyMatches) throw new FeedClearanceError('Licensed request credential does not match its deployment binding');
    let body: unknown;
    try { body = await request.clone().json(); } catch { throw new FeedClearanceError('Licensed model request must be JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { model?: unknown }).model !== 'string') {
      throw new FeedClearanceError('Licensed model request must identify its model');
    }
    requireClearance({ provider: options.provider, endpoint: request.url, accountType: options.accountType, accountEvidence: options.accountEvidence, model: (body as { model: string }).model }, options.datasets);
    return send(new Request(request, { redirect: 'error' }));
  };
}
