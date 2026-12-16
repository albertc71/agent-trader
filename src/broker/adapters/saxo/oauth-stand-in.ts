// Local stand-in for Saxo's OAuth authorization server (/authorize and /token), bound to 127.0.0.1.
// It checks what Saxo's PKCE grant checks: S256 challenge against code_verifier, redirect_uri and
// client_id on the code exchange, single-use rotating refresh tokens, and refresh tokens that expire.
// Tests and offline runs use it in place of sim.logonvalidation.net and live.logonvalidation.net.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface OAuthStandInOptions {
  appKey?: string;
  // Prefix of issued tokens, so a SIM and a LIVE stand-in never issue equal tokens.
  tokenPrefix?: string;
  expiresIn?: number;
  refreshExpiresIn?: number;
  now?: () => number;
}

export interface OAuthRecordedRequest {
  path: string;
  form: Record<string, string>;
  at: number;
}

// gate holds the answer until it resolves, so a test can pause a request in flight; drop closes the connection with no answer.
export interface OAuthReply { status: number; body?: unknown; headers?: Record<string, string>; gate?: Promise<void>; drop?: boolean }

interface RefreshGrant { clientId: string; challenge: string; expiresAt: number; used: boolean }

export function createSaxoOAuthStandIn(options: OAuthStandInOptions = {}) {
  const now = options.now ?? Date.now;
  const prefix = options.tokenPrefix ?? 'sim';
  const settings = {
    appKey: options.appKey ?? 'stand-in-app-key',
    expiresIn: options.expiresIn ?? 1200,
    refreshExpiresIn: options.refreshExpiresIn ?? 2400,
  };
  const codes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();
  const refreshGrants = new Map<string, RefreshGrant>();
  const requests: OAuthRecordedRequest[] = [];
  const queued: OAuthReply[] = [];
  let counter = 0;
  let omitExpiry = false;
  const challengeOf = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const fresh = (kind: string) => `${prefix}-${kind}-${++counter}-${randomBytes(6).toString('hex')}`;

  function issue(clientId: string, challenge: string) {
    const refreshToken = fresh('refresh');
    refreshGrants.set(refreshToken, { clientId, challenge, expiresAt: now() + settings.refreshExpiresIn * 1000, used: false });
    return {
      access_token: fresh('access'),
      token_type: 'Bearer',
      refresh_token: refreshToken,
      ...(omitExpiry ? {} : { expires_in: settings.expiresIn, refresh_token_expires_in: settings.refreshExpiresIn }),
      base_uri: null,
    };
  }

  const invalidGrant = (): OAuthReply => ({ status: 400, body: { error: 'invalid_grant' } });

  function token(form: Record<string, string>): OAuthReply {
    if (form.grant_type === 'authorization_code') {
      const code = codes.get(form.code ?? '');
      codes.delete(form.code ?? '');
      if (!code || code.clientId !== form.client_id || code.redirectUri !== form.redirect_uri || !form.code_verifier ||
          challengeOf(form.code_verifier) !== code.challenge) return invalidGrant();
      return { status: 201, body: issue(code.clientId, code.challenge) };
    }
    if (form.grant_type === 'refresh_token') {
      const grant = refreshGrants.get(form.refresh_token ?? '');
      if (!grant || grant.used || now() >= grant.expiresAt || grant.clientId !== form.client_id ||
          !form.code_verifier || challengeOf(form.code_verifier) !== grant.challenge) return invalidGrant();
      grant.used = true;
      return { status: 201, body: issue(grant.clientId, grant.challenge) };
    }
    return { status: 400, body: { error: 'unsupported_grant_type' } };
  }

  const server = http.createServer((req, res) => {
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch { res.writeHead(400).end(); return; }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      const q = url.searchParams;
      const redirect = q.get('redirect_uri') ?? '';
      let target: URL;
      try { target = new URL(redirect); } catch { res.writeHead(400).end('bad redirect_uri'); return; }
      if (q.get('response_type') !== 'code' || q.get('client_id') !== settings.appKey || q.get('code_challenge_method') !== 'S256' ||
          !q.get('code_challenge') || !q.get('state') || target.hostname !== 'localhost' || target.pathname !== '/agent-trader') {
        res.writeHead(400).end('bad authorize request');
        return;
      }
      const code = fresh('code');
      codes.set(code, { challenge: q.get('code_challenge')!, redirectUri: redirect, clientId: settings.appKey });
      target.searchParams.set('code', code);
      target.searchParams.set('state', q.get('state')!);
      res.writeHead(302, { location: target.toString() }).end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
        requests.push({ path: url.pathname, form, at: now() });
        const reply = queued.shift() ?? token(form);
        const send = () => {
          if (reply.drop) { req.socket.destroy(); return; }
          res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
          res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
        };
        if (reply.gate) void reply.gate.then(send); else send();
      });
      return;
    }
    res.writeHead(404).end();
  });

  let origin: string | null = null;
  return {
    async start(): Promise<string> {
      if (origin) return origin;
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return origin;
    },
    async close(): Promise<void> {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      origin = null;
    },
    get origin() { return origin; },
    requests,
    settings,
    // The next token request gets this answer instead of the real one.
    replyNext(reply: OAuthReply) { queued.push(reply); },
    omitExpiryFields(value = true) { omitExpiry = value; },
    // Forgets queued answers, codes, grants and the request log, so one case cannot leak into the next.
    reset() { queued.length = 0; codes.clear(); refreshGrants.clear(); requests.length = 0; omitExpiry = false; },
    // Fetches the authorize URL as a browser would and returns the redirect it sends back; the
    // test then delivers it to the loopback listener. Production never does this: a person signs in.
    async authorizeRedirect(authorize: string): Promise<string> {
      const answer = await fetch(authorize, { redirect: 'manual' });
      const location = answer.headers.get('location');
      if (answer.status !== 302 || !location) throw new Error(`stand-in authorize answered ${answer.status}`);
      return location;
    },
  };
}
