import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setFeedPolicy } from './feed-policy.ts';

test('approved licensed-feed plan: switched calibration uses only built-in generated examples', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-calibration-'));
  try {
    setFeedPolicy(dir, 'tiingo');
    const loader = join(dir, 'stand-in.mjs');
    writeFileSync(loader, `
      globalThis.fetch = async input => {
        const request = new Request(input);
        if (request.url !== 'https://api.typesafe.ai/v1/systemone') throw new Error('Unexpected destination');
        const choice = value => ({ type: 'choice', choice: value, confidence: 0.9, probabilities: {} });
        const noul = value => ({ type: 'noul', noul: value });
        return new Response(JSON.stringify({ model: 'jev-latest', answers: { ticker_forward: choice('ACME'), ticker_reversed: choice('ACME'), material: noul(0.5), direction: choice('neutral'), contradicts: noul(0.1), promo: noul(0.1), escalate: noul(0.1) }, usage: { input_tokens: 100, output_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
      };
    `);
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, resolve('scripts/jev-calibrate.ts'), '--data', dir],
      { encoding: 'utf8', env: { ...process.env, TYPESAFE_API_KEY: 'generated-model-key' } });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Items evaluated: 4/);
    assert.doesNotMatch(run.stdout + run.stderr, /generated-model-key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
