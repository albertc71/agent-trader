// The desktop app's Models screen, as the captain chose for it: planner mode and each role's provider,
// model and effort may be changed, checked by npm start's own loaders before anything is written.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ENVIRONMENT_DEFAULTS } from '../environment.ts';
import { openFeedCopyRegistry } from '../market/feed-copy-registry.ts';
import { answerPlannerTimeUpdate, plannerTimeAnswerPath, plannerTimeUpdateOffered, readRouteSettings, saveRouteSettings } from './route-settings.ts';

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
  return { plannerConfigPath, shipped };
}

// The schedule config/planner.json shipped with until the US plan moved to New York time.
const OLD = { ukTime: '07:30', usTime: '14:00', timeZone: 'Europe/London', windowMinutes: 30 };

test('a copy holding the old 14:00 London schedule is offered once, and updating it gives the shipped file', t => {
  const { plannerConfigPath, shipped } = installedCopy(t, OLD);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), true);
  assert.deepEqual(answerPlannerTimeUpdate(plannerConfigPath, 'update'), { changed: [plannerConfigPath], schedule: shipped.schedule, answerError: null });
  // Only the schedule differed from today's shipped file, so the updated copy is that file.
  assert.deepEqual(JSON.parse(readFileSync(plannerConfigPath, 'utf8')), shipped);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), false);
  assert.throws(() => answerPlannerTimeUpdate(plannerConfigPath, 'keep'), /nothing changed/);
});

test('keeping the old schedule leaves planner.json byte for byte and is not offered again', t => {
  const { plannerConfigPath } = installedCopy(t, OLD);
  const before = readFileSync(plannerConfigPath, 'utf8');
  assert.deepEqual(answerPlannerTimeUpdate(plannerConfigPath, 'keep'), { changed: [], schedule: OLD, answerError: null });
  assert.equal(readFileSync(plannerConfigPath, 'utf8'), before);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), false);
  assert.throws(() => answerPlannerTimeUpdate(plannerConfigPath, 'update'), /nothing changed/);
  assert.equal(readFileSync(plannerConfigPath, 'utf8'), before);
});

test('a schedule changed by hand in any field is never offered and never rewritten', t => {
  const edits = [{ ukTime: '08:00' }, { usTime: '14:30' }, { timeZone: 'America/New_York' }, { windowMinutes: 45 }, { usTime: '09:00', timeZone: 'market' }];
  for (const edit of edits) {
    const { plannerConfigPath } = installedCopy(t, { ...OLD, ...edit });
    const before = readFileSync(plannerConfigPath, 'utf8');
    assert.equal(plannerTimeUpdateOffered(plannerConfigPath), false, JSON.stringify(edit));
    assert.throws(() => answerPlannerTimeUpdate(plannerConfigPath, 'update'), /nothing changed/, JSON.stringify(edit));
    assert.equal(readFileSync(plannerConfigPath, 'utf8'), before, JSON.stringify(edit));
  }
});

test('a schedule edited by hand after the offer was shown is kept when Update is pressed', t => {
  const { plannerConfigPath } = installedCopy(t, OLD);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), true);
  const edited = readFileSync(plannerConfigPath, 'utf8').replace('"usTime": "14:00"', '"usTime": "14:30"');
  writeFileSync(plannerConfigPath, edited);
  assert.throws(() => answerPlannerTimeUpdate(plannerConfigPath, 'update'), /nothing changed/);
  assert.equal(readFileSync(plannerConfigPath, 'utf8'), edited);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), false);
});

// Intent: an Update the person chose stands once planner.json is saved, even when its answer cannot be
// kept beside it, as on a full disk, so the app still asks for the restart that applies it; a Keep whose
// answer cannot be kept changed nothing, so the offer still stands. A link at the answer's place into a
// missing folder makes that one write fail; Windows needs Developer Mode to make such a link.
test('an update whose answer cannot be kept is still saved and answered with the error, and a keep that cannot be kept stays offered', { skip: process.platform === 'win32' && 'a file link needs Developer Mode on Windows' }, t => {
  const { plannerConfigPath, shipped } = installedCopy(t, OLD);
  symlinkSync(join(dirname(plannerConfigPath), 'missing', 'answer.json'), plannerTimeAnswerPath(plannerConfigPath));
  const before = readFileSync(plannerConfigPath, 'utf8');
  assert.throws(() => answerPlannerTimeUpdate(plannerConfigPath, 'keep'), /ENOENT/);
  assert.equal(readFileSync(plannerConfigPath, 'utf8'), before);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), true);
  const { answerError, ...saved } = answerPlannerTimeUpdate(plannerConfigPath, 'update');
  assert.deepEqual(saved, { changed: [plannerConfigPath], schedule: shipped.schedule });
  assert.match(answerError ?? '', /ENOENT/);
  assert.deepEqual(JSON.parse(readFileSync(plannerConfigPath, 'utf8')), shipped);
  assert.equal(plannerTimeUpdateOffered(plannerConfigPath), false);
});

// Intent: only a whole answer uses up the one-time offer. An interrupted write of a Keep, as on a full disk,
// can leave the answer file empty or cut short; then the offer still stands, planner.json is unchanged, and
// Keep can be answered again.
test('an answer left empty or cut short by an interrupted write does not use up the offer, which can be answered again', t => {
  for (const left of ['', '{"answer":"ke']) {
    const { plannerConfigPath } = installedCopy(t, OLD);
    const before = readFileSync(plannerConfigPath, 'utf8');
    writeFileSync(plannerTimeAnswerPath(plannerConfigPath), left);
    assert.equal(plannerTimeUpdateOffered(plannerConfigPath), true, JSON.stringify(left));
    assert.deepEqual(answerPlannerTimeUpdate(plannerConfigPath, 'keep'), { changed: [], schedule: OLD, answerError: null }, JSON.stringify(left));
    assert.equal(readFileSync(plannerConfigPath, 'utf8'), before, JSON.stringify(left));
    assert.equal(plannerTimeUpdateOffered(plannerConfigPath), false, JSON.stringify(left));
  }
});

// The installed app's layout: planner.json in <home>/config and each engine's data folder beside it, as
// desktop/src/main.ts passes them. A licensed-feed purge refuses while its data folder holds a file it does
// not know, so the answer must not be kept there. Each answer belongs to one planner config: planner.conf
// beside planner.json shares its stem, and a planner.json in another folder shares its name.
test('each answer is kept beside its own planner config: one beside it with the same stem or one in another folder is still offered, and a feed purge of either data folder completes', t => {
  const home = mkdtempSync(join(tmpdir(), 'agent-trader-installed-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const shipped = JSON.parse(readFileSync(new URL('planner.json', config), 'utf8'));
  const write = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ ...shipped, schedule: OLD }, null, 2)}\n`);
  };
  const installed = join(home, 'config', 'planner.json');
  const sameStem = join(home, 'config', 'planner.conf');
  const other = join(home, 'other', 'planner.json');
  for (const path of [installed, sameStem, other]) write(path);
  const kept = readFileSync(installed, 'utf8');

  answerPlannerTimeUpdate(installed, 'keep');
  assert.equal(plannerTimeUpdateOffered(sameStem), true);
  assert.deepEqual(answerPlannerTimeUpdate(sameStem, 'update'), { changed: [sameStem], schedule: shipped.schedule, answerError: null });
  for (const environment of ['demo', 'real'] as const) {
    const registry = openFeedCopyRegistry(join(home, ENVIRONMENT_DEFAULTS[environment].dataDir));
    registry.purge();
    assert.equal(registry.isDisabled(), true, environment);
  }
  for (const path of [installed, sameStem]) {
    assert.equal(dirname(plannerTimeAnswerPath(path)), dirname(installed), path);
    assert.equal(existsSync(plannerTimeAnswerPath(path)), true, path);
    assert.equal(plannerTimeUpdateOffered(path), false, path);
  }
  assert.equal(readFileSync(installed, 'utf8'), kept);
  assert.equal(plannerTimeUpdateOffered(other), true);
});
