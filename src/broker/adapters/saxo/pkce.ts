// OAuth 2.0 Authorization Code Grant with PKCE for Saxo OpenAPI: the code_verifier, S256
// challenge, state, the authorize URL pinned to Saxo's SIM or LIVE authorization host, and an
// ephemeral loopback listener for the redirect. A person completes the sign-in in their own browser;
// nothing here types a password or drives a page.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SaxoEnvironment } from './venue.ts';

export const SAXO_AUTH_ORIGIN: Readonly<Record<SaxoEnvironment, string>> = Object.freeze({
  sim: 'https://sim.logonvalidation.net',
  live: 'https://live.logonvalidation.net',
});

// The registered AppUrl is http://localhost/agent-trader with no port; Saxo accepts any port on a
// loopback redirect, so the listener takes a free one and the redirect_uri adds it.
export const REDIRECT_PATH = '/agent-trader';
export const REDIRECT_HOST = 'localhost';

// 32 random bytes in base64url are 43 characters, the shortest verifier RFC 7636 allows.
export const newCodeVerifier = () => randomBytes(32).toString('base64url');
export const newState = () => randomBytes(24).toString('base64url');
export const codeChallenge = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');

export function authorizeUrl(params: {
  environment: SaxoEnvironment;
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  origin?: string;
}): URL {
  const url = new URL('/authorize', params.origin ?? SAXO_AUTH_ORIGIN[params.environment]);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  return url;
}

export interface LoopbackListener {
  redirectUri: string;
  // Resolves with the authorization code of the first callback carrying the expected state.
  code: Promise<string>;
  close(): Promise<void>;
}

const page = (title: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title><p>${title}. You can close this tab.</p>`;

export async function startLoopbackListener(state: string, timeoutMs = 300_000): Promise<LoopbackListener> {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  code.catch(() => undefined);
  let port = 0;
  const server = http.createServer((req, res) => {
    const host = req.headers.host ?? '';
    // A request target that is not a URL is a probe, never the sign-in: answer it and carry on.
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { res.writeHead(400).end(); return; }
    // Only the browser's own redirect to this exact path and Host is answered; anything else gets 404
    // and never touches the sign-in, so a probe or a DNS-rebinding page cannot complete or cancel it.
    const hostOk = host === `localhost:${port}` || host === `127.0.0.1:${port}`;
    if (req.method !== 'GET' || url.pathname !== REDIRECT_PATH || !hostOk) {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const got = url.searchParams.get('state');
    if (got !== state) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(page('Sign-in request not recognised'));
      return;
    }
    if (error) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(page('Saxo sign-in was refused'));
      rejectCode(new Error(`Saxo sign-in refused: ${/^[A-Za-z_]{1,40}$/.test(error) ? error : 'error'}`));
      return;
    }
    const authorizationCode = url.searchParams.get('code');
    if (!authorizationCode || authorizationCode.length > 2048) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(page('Sign-in answer had no code'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(page('Signed in to Saxo'));
    resolveCode(authorizationCode);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = (server.address() as AddressInfo).port;
  const timer = setTimeout(() => rejectCode(new Error('Saxo sign-in timed out')), timeoutMs);
  timer.unref();
  const close = () => new Promise<void>(resolve => {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return { redirectUri: `http://${REDIRECT_HOST}:${port}${REDIRECT_PATH}`, code, close };
}
