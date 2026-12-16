// Intent: the approved Phase 3 scope - a bounded weekly multi-model research run whose hypotheses
// cite their evidence, whose Validator comes from another model family and can only veto, and whose
// every tested hypothesis is a journal trial; approval stays an operator's act. Evidence is built
// from real SEC filings and the generated AAPL bars; the model replies are scripted, so these tests
// prove the run's handling, not a real model's answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ETORO_COSTS } from '../broker/adapters/etoro/venue.ts';
import { UnknownCostError } from '../lab/backtest.ts';
import { DEFAULT_OPTIONS } from '../lab/gates.ts';
import { readJournal } from '../lab/journal.ts';
import { createLlmCaller } from '../llm/caller.ts';
import type { LlmCall } from '../llm/caller.ts';
import { loadLlmConfig, requireRoutes } from '../llm/config.ts';
import { RESEARCH_ROLES } from './roles.ts';
import type { Route } from '../llm/config.ts';
import { parseEightKs } from '../news/eightk.ts';
import { clusters, parseForm4, purchases, withoutAmended } from '../news/form4.ts';
import { SpendCapError } from '../planner/claude-api.ts';
import type { SpendCap } from '../planner/claude-api.ts';
import type { Candle } from '../broker/adapter.ts';
import { runBudget } from './budget.ts';
import { buildEvidence } from './evidence.ts';
import { checkFamilies, isoWeek, ResearchFamilyError, ResearchRouteError, runResearch, WeeklyRunTakenError } from './run.ts';

const fixtures = new URL('../fixtures/', import.meta.url);
const form4Dir = new URL('form4/', fixtures);
const filings = readdirSync(form4Dir).filter(f => f.endsWith('.xml')).map(f => parseForm4(readFileSync(new URL(f, form4Dir), 'utf8'), f.slice(0, -4)));
const eightKs = parseEightKs(JSON.parse(readFileSync(new URL('edgar-nvda-submissions.json', fixtures), 'utf8')), { symbol: 'NVDA', cik: 1045810 }, '2026-08-01');
const candles = JSON.parse(readFileSync(new URL('generated-candles.json', fixtures), 'utf8')) as { cases: Record<'AAPL', { now: string; daily: Candle[] }> };
const bars = candles.cases.AAPL.daily.filter(b => b.fromDate.slice(0, 10) < candles.cases.AAPL.now.slice(0, 10)).sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  .map(b => ({ date: b.fromDate.slice(0, 10), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 }));
const dataset = {
  digest: 'fixture-aapl-2026', securities: [{ symbol: 'AAPL', market: 'us', firstDate: bars[0].date, lastDate: bars.at(-1)!.date, delisted: false, bars }],
  manifest: { format: 1 as const, digest: 'fixture-aapl-2026', files: {}, securities: [], quarantined: [], survivorshipFree: false, firstDate: bars[0].date, lastDate: bars.at(-1)!.date },
};
const evidence = buildEvidence({ clusters: clusters(withoutAmended(filings).flatMap(purchases)), eightKs, journal: [], dataset: { digest: dataset.digest, firstDate: dataset.manifest.firstDate, lastDate: dataset.manifest.lastDate, stocks: 1, delisted: 0, survivorshipFree: false } });
const route = (role: string, provider: Route['provider'], model: string, family: string): Route => ({ role, provider, model, effort: 'high', maxOutputTokens: 4096, family, needsKey: true, rates: null });
const ROUTES = {
  alphaResearcher: route('alphaResearcher', 'xai', 'grok-4.3', 'xai'),
  strategyAuthor: route('strategyAuthor', 'google', 'gemini-4-neon', 'google'),
  adversarialValidator: route('adversarialValidator', 'anthropic-api', 'claude-opus-5-5', 'anthropic'),
};

const HYPOTHESES = { hypotheses: [
  { title: 'Insider cluster breakout', kind: 'breakout', thesis: 'When several insiders buy in the open market within two weeks, the stock tends to break out above its recent range [e2].', invalidation: 'Breakouts after insider clusters fail as often as other breakouts over two years.' },
  { title: 'Results pullback', kind: 'pullback', thesis: 'After a results 8-K the stock often dips while its trend holds, and dips in an uptrend recover [e3, e1].', invalidation: 'Pullbacks after results keep falling through the trend average.' },
] };
const TEMPLATE = { id: 'insider-breakout', kind: 'breakout', description: 'Breakouts above the recent high after insider buying [e2]',
  params: [{ name: 'atrPeriod', value: 14 }, { name: 'stopAtr', value: 1.5 }, { name: 'targetAtr', value: 3 }, { name: 'maxHoldBars', value: 5 }, { name: 'cooldownLosses', value: 0 }, { name: 'cooldownBars', value: 0 }, { name: 'lookback', value: 5 }, { name: 'trendPeriod', value: 10 }],
  grid: [{ name: 'lookback', values: [5, 10] }] };
const PULLBACK = { id: 'results-pullback', kind: 'pullback', description: 'Dips after results in an uptrend [e3]',
  params: [{ name: 'atrPeriod', value: 14 }, { name: 'stopAtr', value: 1 }, { name: 'targetAtr', value: 0.8 }, { name: 'maxHoldBars', value: 5 }, { name: 'cooldownLosses', value: 0 }, { name: 'cooldownBars', value: 0 }, { name: 'trendPeriod', value: 10 }, { name: 'rsiPeriod', value: 14 }, { name: 'rsiBelow', value: 35 }, { name: 'exitRsiAbove', value: 60 }],
  grid: [{ name: 'rsiBelow', values: [30, 35] }] };
const NO_OBJECTION = { verdict: 'no-objection', reasons: 'The cluster is real [e2] but the dataset is survivors only [e1].' };

function scripted(replies: Record<string, unknown[]>) {
  const calls: LlmCall[] = [];
  const call = async (spec: LlmCall) => {
    calls.push(spec);
    const next = replies[spec.role].shift();
    if (next instanceof Error) throw next;
    return { model: ROUTES[spec.role as keyof typeof ROUTES].model, text: JSON.stringify(next), usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, costMicros: 0 } };
  };
  return { call, calls };
}

const day = { reservePlanningCall: () => ({ allowed: true, reservationId: 1, spentMicros: 0, capMicros: 3_000_000, reason: null }), settle: () => ({}) } as unknown as SpendCap;
const OPTIONS = { ...DEFAULT_OPTIONS, assumedCosts: { us: { spreadBps: 3 } }, seed: 'research-fixture', inSamplePermutations: 4, walkForwardPermutations: 3, trainBars: 20, stepBars: 5 };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'research-run-'));
  const base = { routes: ROUTES, budget: runBudget(day, 1_000_000), evidence, universe: ['AAPL', 'NVDA', 'CBKM'], dataset, venue: 'etoro', costs: ETORO_COSTS, options: OPTIONS,
    journalDir: join(dir, 'journal'), runsDir: join(dir, 'runs'), gitHead: null, now: () => new Date('2026-12-07T09:00:00.000Z') };
  return { dir, base };
}

test('Spec research run: each reviewed hypothesis becomes a journal trial with its cited sources, models and Validator answer', async () => {
  const { dir, base } = setup();
  try {
    const { call, calls } = scripted({ alphaResearcher: [HYPOTHESES], strategyAuthor: [TEMPLATE, PULLBACK], adversarialValidator: [NO_OBJECTION] });
    const record = await runResearch({ ...base, call });
    assert.deepEqual(calls.map(c => c.role), ['alphaResearcher', 'strategyAuthor', 'adversarialValidator', 'strategyAuthor']);
    assert.equal(record.status, 'finished');
    assert.deepEqual(record.outcomes.map(o => o.stage), ['tested', 'review-rejected']);
    assert.equal(record.outcomes[1].detail, "C4 a combination's target is 0.80 stops away, nearer than its stop");
    const journal = readJournal(base.journalDir);
    assert.equal(journal.length, 1);
    const trial = journal[0].record;
    assert.equal(trial.author, 'research 2026-W50: google/gemini-4-neon');
    const research = trial.research as Record<string, any>;
    assert.equal(research.hypothesis.thesis, 'When several insiders buy in the open market within two weeks, the stock tends to break out above its recent range [1].');
    assert.deepEqual(research.models, { alphaResearcher: 'xai/grok-4.3', strategyAuthor: 'google/gemini-4-neon', adversarialValidator: 'anthropic-api/claude-opus-5-5' });
    assert.equal(research.validator.reasons, 'The cluster is real [1] but the dataset is survivors only [2].');
    assert.match(research.sources[0], /^\[1\] SEC EDGAR Form 4, CBKM, as of 2025-12-24: 7 insiders bought US\$50,490 /);
    assert.equal(trial.verdict, 'REJECT');
    const saved = JSON.parse(readFileSync(join(base.runsDir, '2026-W50.json'), 'utf8'));
    assert.deepEqual([saved.status, saved.outcomes[0].trial.id], ['finished', 'T-000001']);
    assert.equal(existsSync(join(dir, 'registry')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spec research run: a Validator veto, or a reply it cannot cite, adds validator-veto and the trial is REJECT', async () => {
  const { dir, base } = setup();
  try {
    const { call } = scripted({ alphaResearcher: [{ hypotheses: [HYPOTHESES.hypotheses[0]] }], strategyAuthor: [TEMPLATE], adversarialValidator: [{ verdict: 'no-objection', reasons: 'Looks fine.' }] });
    const record = await runResearch({ ...base, call });
    assert.deepEqual(record.outcomes[0].validator, { veto: true, reasons: 'Validator reply refused: The Validator reasons cites no evidence' });
    assert.ok((readJournal(base.journalDir)[0].record.failed as string[]).includes('validator-veto'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spec research run: a hypothesis citing evidence it was not shown stops the run with no trial', async () => {
  const { dir, base } = setup();
  try {
    const invented = { hypotheses: [{ ...HYPOTHESES.hypotheses[0], thesis: `${HYPOTHESES.hypotheses[0].thesis} Analysts agree [e999].` }] };
    const { call, calls } = scripted({ alphaResearcher: [invented], strategyAuthor: [], adversarialValidator: [] });
    const record = await runResearch({ ...base, call });
    assert.deepEqual([record.status, record.stopReason], ['stopped', 'Alpha Researcher reply refused: Hypothesis 1 cites e999, which the evidence does not hold']);
    assert.equal(calls.length, 1);
    assert.equal(existsSync(base.journalDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spec research run: a second run in the same ISO week is refused before any model is asked', async () => {
  const { dir, base } = setup();
  try {
    await runResearch({ ...base, call: scripted({ alphaResearcher: [{ hypotheses: [] }], strategyAuthor: [], adversarialValidator: [] }).call });
    const second = scripted({ alphaResearcher: [HYPOTHESES], strategyAuthor: [], adversarialValidator: [] });
    await assert.rejects(runResearch({ ...base, now: () => new Date('2026-12-13T22:00:00.000Z'), call: second.call }), WeeklyRunTakenError);
    assert.equal(second.calls.length, 0);
    assert.deepEqual([isoWeek(new Date('2026-12-07T00:00:00Z')), isoWeek(new Date('2027-01-01T12:00:00Z')), isoWeek(new Date('2027-01-04T00:00:00Z'))], ['2026-W50', '2026-W53', '2027-W01']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spec research run: a refused spend reservation stops the run and keeps what was done', async () => {
  const { dir, base } = setup();
  try {
    const { call } = scripted({ alphaResearcher: [HYPOTHESES], strategyAuthor: [TEMPLATE, new SpendCapError('US$0.9000 held by this research run plus US$0.2000 would pass its US$1.00 budget')], adversarialValidator: [NO_OBJECTION] });
    const record = await runResearch({ ...base, call });
    assert.deepEqual([record.status, record.stopReason], ['stopped', 'US$0.9000 held by this research run plus US$0.2000 would pass its US$1.00 budget']);
    assert.deepEqual(record.outcomes.map(o => o.stage), ['tested', 'author-failed']);
    assert.equal(readJournal(base.journalDir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spec research run: a Validator of the same family as the Alpha Researcher or the Author is refused', () => {
  assert.throws(() => checkFamilies({ ...ROUTES, alphaResearcher: route('alphaResearcher', 'anthropic-api', 'claude-sonnet-5-5', 'anthropic') }), ResearchFamilyError);
  assert.doesNotThrow(() => checkFamilies(ROUTES));
});

// Refuse unsupported programs and unknown trading costs before claiming the week.
test('Spec research run: a run with no assumed US spread, or a role on an unsupported subscription CLI, is refused before the week is claimed or any model is asked', async () => {
  const { dir, base } = setup();
  try {
    for (const [input, error] of [
      [{ ...base, options: { ...OPTIONS, assumedCosts: {} } }, UnknownCostError],
      [{ ...base, routes: { ...ROUTES, strategyAuthor: { ...route('strategyAuthor', 'claude-cli', 'sonnet', 'anthropic'), needsKey: false }, adversarialValidator: route('adversarialValidator', 'google', 'gemini-4-neon', 'google') } }, ResearchRouteError],
      [{ ...base, routes: { ...ROUTES, adversarialValidator: { ...route('adversarialValidator', 'codex-cli', 'gpt-6-luna', 'openai'), needsKey: false } } }, ResearchRouteError],
    ] as const) {
      const { call, calls } = scripted({ alphaResearcher: [HYPOTHESES], strategyAuthor: [TEMPLATE], adversarialValidator: [NO_OBJECTION] });
      await assert.rejects(runResearch({ ...input, call }), error);
      assert.equal(calls.length, 0);
      assert.equal(existsSync(base.runsDir), false, 'the week stays unclaimed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('AGT-257: shipped weekly routes send ideas and templates to tool-free Codex before independent validation', async t => {
  const { dir, base } = setup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'codex.jsonl');
  const cli = join(dir, 'codex.mjs');
  writeFileSync(cli, `
    import { appendFileSync, readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'debug' && args[1] === 'models') {
      console.log(JSON.stringify({ models: [{ slug: 'gpt-6-luna' }, { slug: 'gpt-6-astra' }] }));
    } else {
      const schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
      const model = args[args.indexOf('--model') + 1];
      const drafting = Object.hasOwn(schema.properties, 'hypotheses');
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ model, drafting, sandbox: args[args.indexOf('--sandbox') + 1], webDisabled: args.includes('web_search="disabled"') }) + '\\n');
      const answer = drafting ? ${JSON.stringify({ hypotheses: HYPOTHESES.hypotheses.slice(0, 1) })} : ${JSON.stringify(TEMPLATE)};
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2000, output_tokens: 400 } }));
    }
  `);
  const llm = loadLlmConfig();
  const routes = requireRoutes(llm, RESEARCH_ROLES);
  let validations = 0;
  const { call } = createLlmCaller({ routes, allowFableModels: llm.allowFableModels, spendCap: base.budget,
    readKey: () => { throw new Error('Subscription research should not read an API key'); }, purposePrefix: 'research',
    timeoutMs: 10_000, maxOutputBytes: 64 * 1024,
    cliPrograms: { 'codex-cli': { command: [process.execPath, cli], env: {} } },
    claudeProgram: { command: ['stand-in'], env: {} },
    sendCli: async (_program, spec) => {
      validations++;
      assert.match(spec.request, /Breakouts above the recent high after insider buying/);
      return { model: 'claude-opus-5-5', text: JSON.stringify(NO_OBJECTION), usage: { inputTokens: 1500, outputTokens: 35, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 } };
    },
  });
  const record = await runResearch({ ...base, routes, call });
  const observed = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(observed, [
    { model: 'gpt-6-luna', drafting: true, sandbox: 'read-only', webDisabled: true },
    { model: 'gpt-6-astra', drafting: false, sandbox: 'read-only', webDisabled: true },
  ]);
  assert.equal(validations, 1);
  assert.deepEqual(record.outcomes.map(outcome => outcome.stage), ['tested']);
  assert.equal(readJournal(base.journalDir).length, 1);
  assert.equal(record.chargedMicros, 0);
  t.diagnostic(`Weekly research ran ${observed.length} Codex drafting calls and ${validations} independent validation against stand-ins, then saved one lab trial.`);
});
