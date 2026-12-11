// The desktop app's Models screen, as the captain chose for it: planner mode and each role's provider,
// model and effort may be changed, checked by npm start's own loaders before anything is written.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { answerPlannerTimeUpdate, plannerTimeUpdateOffered, readRouteSettings, saveRouteSettings } from './route-settings.ts';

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

// The one-time planning time offer the captain chose for installed apps, which keep the planner.json they
// were first given: a copy still holding the old shipped schedule, the US plan at 14:00 London, is offered
// the 09:00 New York time once, and only the person's answer changes the file.
function installedCopy(t: import('node:test').TestContext, schedule: Record<string, unknown>) {
  const { plannerConfigPath } = scratchConfig(t);
  const shipped = JSON.parse(readFileSync(plannerConfigPath, 'utf8'));
  writeFileSync(plannerConfigPath, `${JSON.stringify({ ...shipped, schedule }, null, 2)}\n`);
  return { paths: { plannerConfigPath, answerPath: join(dirname(plannerConfigPath), 'data', 'planner-time-update.json') }, shipped };
}

// The schedule config/planner.json shipped with until the US plan moved to New York time.
const OLD = { ukTime: '07:30', usTime: '14:00', timeZone: 'Europe/London', windowMinutes: 30 };

test('a copy holding the old 14:00 London schedule is offered once, and updating it gives the shipped file', t => {
  const { paths, shipped } = installedCopy(t, OLD);
  assert.equal(plannerTimeUpdateOffered(paths), true);
  assert.deepEqual(answerPlannerTimeUpdate(paths, 'update'), { changed: [paths.plannerConfigPath] });
  // Only the schedule differed from today's shipped file, so the updated copy is that file.
  assert.deepEqual(JSON.parse(readFileSync(paths.plannerConfigPath, 'utf8')), shipped);
  assert.equal(plannerTimeUpdateOffered(paths), false);
  assert.throws(() => answerPlannerTimeUpdate(paths, 'keep'), /nothing changed/);
});

test('keeping the old schedule leaves planner.json byte for byte and is not offered again', t => {
  const { paths } = installedCopy(t, OLD);
  const before = readFileSync(paths.plannerConfigPath, 'utf8');
  assert.deepEqual(answerPlannerTimeUpdate(paths, 'keep'), { changed: [] });
  assert.equal(readFileSync(paths.plannerConfigPath, 'utf8'), before);
  assert.equal(plannerTimeUpdateOffered(paths), false);
  assert.throws(() => answerPlannerTimeUpdate(paths, 'update'), /nothing changed/);
  assert.equal(readFileSync(paths.plannerConfigPath, 'utf8'), before);
});

test('a schedule changed by hand in any field is never offered and never rewritten', t => {
  const edits = [{ ukTime: '08:00' }, { usTime: '14:30' }, { timeZone: 'America/New_York' }, { windowMinutes: 45 }, { usTime: '09:00', timeZone: 'market' }];
  for (const edit of edits) {
    const { paths } = installedCopy(t, { ...OLD, ...edit });
    const before = readFileSync(paths.plannerConfigPath, 'utf8');
    assert.equal(plannerTimeUpdateOffered(paths), false, JSON.stringify(edit));
    assert.throws(() => answerPlannerTimeUpdate(paths, 'update'), /nothing changed/, JSON.stringify(edit));
    assert.equal(readFileSync(paths.plannerConfigPath, 'utf8'), before, JSON.stringify(edit));
  }
});
