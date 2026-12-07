// The desktop app's Models screen, as the captain chose for it: planner mode and each role's provider,
// model and effort may be changed, checked by npm start's own loaders before anything is written.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRouteSettings, saveRouteSettings } from './route-settings.ts';

const config = new URL('../../config/', import.meta.url);

function scratchConfig(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-trader-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { plannerConfigPath: join(dir, 'planner.json'), llmConfigPath: join(dir, 'llm.json') };
  copyFileSync(new URL('planner.json', config), paths.plannerConfigPath);
  copyFileSync(new URL('llm.json', config), paths.llmConfigPath);
  return paths;
}

test('a route the loader refuses is reported with its reason and writes nothing', t => {
  const paths = scratchConfig(t);
  const before = [readFileSync(paths.plannerConfigPath, 'utf8'), readFileSync(paths.llmConfigPath, 'utf8')];
  // The Strategy Author and Adversarial Validator must come from different provider families.
  assert.throws(
    () => saveRouteSettings(paths, { mode: 'providers', roles: { adversarialValidator: { provider: 'google', model: 'gemini-4-neon', effort: 'high' } } }),
    /different provider family/,
  );
  assert.deepEqual([readFileSync(paths.plannerConfigPath, 'utf8'), readFileSync(paths.llmConfigPath, 'utf8')], before);
});

test('a checked edit changes only the planner mode and the edited role, keeping maxOutputTokens', t => {
  const paths = scratchConfig(t);
  const plannerBefore = JSON.parse(readFileSync(paths.plannerConfigPath, 'utf8'));
  const llmBefore = JSON.parse(readFileSync(paths.llmConfigPath, 'utf8'));
  const saved = saveRouteSettings(paths, { mode: 'providers', roles: { analyst: { provider: 'xai', model: 'grok-4.3', effort: 'none' } } });
  assert.deepEqual(saved.changed, [paths.llmConfigPath, paths.plannerConfigPath]);
  assert.deepEqual(JSON.parse(readFileSync(paths.plannerConfigPath, 'utf8')), { ...plannerBefore, mode: 'providers' });
  assert.deepEqual(JSON.parse(readFileSync(paths.llmConfigPath, 'utf8')), {
    ...llmBefore,
    roles: { ...llmBefore.roles, analyst: { provider: 'xai', model: 'grok-4.3', effort: 'none', maxOutputTokens: llmBefore.roles.analyst.maxOutputTokens } },
  });
  const read = readRouteSettings(paths);
  assert.equal(read.mode, 'providers');
  assert.equal(read.roles.analyst.provider, 'xai');
});

test('a role the config does not name cannot be added', t => {
  const paths = scratchConfig(t);
  assert.throws(() => saveRouteSettings(paths, { mode: 'claude-cli', roles: { trader: { provider: 'xai', model: 'grok-4.3', effort: 'none' } } }), /no role trader/);
});
