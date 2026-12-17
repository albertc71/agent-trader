import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchSaxo, launchSaxoBrowser, openSaxoAuthorize, type SaxoHandlers } from '../src/saxo-requests.ts';

// The approved desktop part routes actions only to their named Saxo engine.
test('Saxo desktop actions stay on their named engine and only Live accepts first-ten answers', () => {
  const actions = ['start', 'halt', 'resume', 'flatten', 'approval', 'accept-disclaimer', 'dismiss-disclaimer'];
  const bind = (mode: string): SaxoHandlers => ({
    start: () => `${mode}:start`, halt: () => `${mode}:halt`, resume: () => `${mode}:resume`, flatten: () => `${mode}:flatten`,
    approval: () => `${mode}:approval`, 'accept-disclaimer': () => `${mode}:accept-disclaimer`, 'dismiss-disclaimer': () => `${mode}:dismiss-disclaimer`,
  });
  const handlers = { sim: bind('sim'), live: bind('live') };
  for (const mode of ['sim', 'live', 'paper', 'demo']) {
    for (const command of [...actions, 'sign-in', 'constructor']) {
      if ((mode === 'live' || mode === 'sim' && command !== 'approval') && actions.includes(command)) {
        assert.equal(dispatchSaxo(handlers, { mode, command }), `${mode}:${command}`);
      } else assert.throws(() => dispatchSaxo(handlers, { mode, command }), Error);
    }
  }
});

// The approved desktop part admits only the two exact Saxo authorize destinations through main.
test('Saxo sign-in opens only the exact authorize endpoint for its selected engine', () => {
  const endpoints = [
    'https://sim.logonvalidation.net/authorize', 'https://live.logonvalidation.net/authorize',
    'https://sim.logonvalidation.net:443/authorize', 'http://sim.logonvalidation.net/authorize',
    'https://sim.logonvalidation.net@example.net/authorize', 'https://x@live.logonvalidation.net/authorize',
    'https://live.logonvalidation.net.example.net/authorize', 'https://live.logonvalidation.net/Authorize',
    'https://live.logonvalidation.net/%61uthorize', 'https://live.logonvalidation.net/authorize/',
    'https://live.logonvalidation.net/authorize?redirect_uri=https://example.net',
    'https://live.logonvalidation.net/authorize#fragment', ' https://live.logonvalidation.net/authorize',
    'https://live.logonvalidation.net/other/../authorize', new URL('https://live.logonvalidation.net/authorize'), null,
  ];
  for (const mode of ['sim', 'live', 'paper', null]) {
    for (const [index, endpoint] of endpoints.entries()) {
      const calls: unknown[] = [];
      const open = () => openSaxoAuthorize({ mode, endpoint }, (actual, target) => { calls.push(actual, target); });
      if (mode === 'sim' && index === 0 || mode === 'live' && index === 1) {
        open();
        assert.deepEqual(calls, [mode, endpoint]);
      } else {
        assert.throws(open, /endpoint refused/);
        assert.deepEqual(calls, []);
      }
    }
  }
});

// A renderer names an engine; only an authorization URL prepared by its worker is sent to the browser.
test('Saxo external launch forwards only a pinned, complete PKCE authorization URL', async () => {
  const endpoints = { sim: 'https://sim.logonvalidation.net/authorize', live: 'https://live.logonvalidation.net/authorize' };
  const valid = { response_type: 'code', client_id: 'recorded-saxo-app', redirect_uri: 'http://localhost:48123/agent-trader',
    code_challenge: 'A'.repeat(43), code_challenge_method: 'S256', state: 'B'.repeat(32) };
  for (const mode of ['sim', 'live'] as const) {
    for (const candidate of [
      { endpoint: endpoints[mode], fields: valid, allowed: true },
      { endpoint: endpoints[mode === 'sim' ? 'live' : 'sim'], fields: valid, allowed: false },
      { endpoint: endpoints[mode].replace('/authorize', ':443/authorize'), fields: valid, allowed: false },
      { endpoint: endpoints[mode] + '/reenter', fields: valid, allowed: false },
      { endpoint: endpoints[mode], fields: { ...valid, redirect_uri: 'https://www.saxotrader.com/agent-trader' }, allowed: false },
      { endpoint: endpoints[mode], fields: { ...valid, code_challenge_method: 'plain' }, allowed: false },
      { endpoint: endpoints[mode], fields: { ...valid, return_to: 'https://www.saxotrader.com' }, allowed: false },
    ]) {
      const url = `${candidate.endpoint}?${new URLSearchParams(candidate.fields as Record<string, string>)}`;
      const opened: string[] = [];
      const launch = () => launchSaxoBrowser(mode, url, async actual => { opened.push(actual); });
      if (candidate.allowed) { await launch(); assert.deepEqual(opened, [url]); }
      else { assert.throws(launch, /refused/); assert.deepEqual(opened, []); }
    }
  }
});
