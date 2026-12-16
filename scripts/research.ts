// The weekly research plane from the command line. It runs only in a linked git worktree with no
// broker key in reach (src/research/isolation.ts), and writes the research journal and its run
// records, never the registry or an order.
//   npm run research -- universe --candidates <symbols.txt> --eligibility <probe.json> [--out research/universe.json]
//   npm run research -- edgar [--universe research/universe.json] [--days 90] [--out research/signals.json]
//   npm run research -- run --dataset <folder> [--signals research/signals.json] [--budget-usd 1]
//                        [--assume us.spreadBps=4 ...] [--spend-ledger <risk.sqlite>] [--seed <text>]
//   npm run research -- status
// Options: --journal <folder> (default journal), --runs <folder> (default research/runs).
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Entry } from '../src/keyring.ts';
import { readSecContact } from '../src/keystore.ts';
import { loadDataset } from '../src/lab/data.ts';
import { DEFAULT_OPTIONS } from '../src/lab/gates.ts';
import { readJournal } from '../src/lab/journal.ts';
import { costsFor, parseAssumptions } from '../src/lab/venues.ts';
import { createLlmCaller } from '../src/llm/caller.ts';
import { loadLlmConfig, requireRoutes } from '../src/llm/config.ts';
import { credentialKeyReader } from '../src/llm/keys.ts';
import { createEdgar, createSubmissionsGetter, OtherIssuerForm4Error, SEC_ARCHIVE_HOST } from '../src/news/edgar.ts';
import type { EightKEvent } from '../src/news/eightk.ts';
import { clusters, DEFAULT_CLUSTER_RULE, purchases, withoutAmended } from '../src/news/form4.ts';
import type { Form4Filing } from '../src/news/form4.ts';
import { createJsonGetter, createTextGetter } from '../src/news/http.ts';
import { loadRiskConfig } from '../src/risk/config.ts';
import { createSpendCap } from '../src/risk/spend.ts';
import { openRiskStore } from '../src/risk/store.ts';
import { refuseRecordedIbkrStores } from '../src/environment.ts';
import { runBudget } from '../src/research/budget.ts';
import { buildEvidence } from '../src/research/evidence.ts';
import { assertIsolated } from '../src/research/isolation.ts';
import { RESEARCH_ROLES } from '../src/research/roles.ts';
import { checkFamilies, checkProviders, isoWeek, runResearch } from '../src/research/run.ts';
import type { RunRecord } from '../src/research/run.ts';
import { codexState, installedCodex } from '../src/planner/codex-cli.ts';
import { claudeState, installedClaude } from '../src/planner/claude-cli.ts';
import { buildUniverse, parseUniverse, tickerMap } from '../src/research/universe.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  candidates: { type: 'string' }, eligibility: { type: 'string' }, universe: { type: 'string', default: join('research', 'universe.json') },
  days: { type: 'string', default: '90' }, out: { type: 'string' }, signals: { type: 'string', default: join('research', 'signals.json') },
  dataset: { type: 'string' }, 'budget-usd': { type: 'string', default: '1' }, 'spend-ledger': { type: 'string' }, seed: { type: 'string' }, assume: { type: 'string', multiple: true, default: [] },
  journal: { type: 'string', default: 'journal' }, runs: { type: 'string', default: join('research', 'runs') }, data: { type: 'string', default: 'data' } } });
const [command] = positionals;
if (command === 'run' && values['spend-ledger']) refuseRecordedIbkrStores([values['spend-ledger']]);

process.on('uncaughtException', error => {
  console.error(`research: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
});

const git = (...args: string[]) => { try { return execFileSync('git', args, { encoding: 'utf8' }).trim(); } catch { return null; } };
const gitDir = git('rev-parse', '--absolute-git-dir');
const commonDir = (() => { const dir = git('rev-parse', '--git-common-dir'); return dir ? resolve(dir) : null; })();
assertIsolated({ gitDir, gitCommonDir: commonDir, env: process.env, dataDir: values.data as string });
// Marks this worktree for .claude/hooks/guard.mjs, which guards agent edits only where research runs.
const top = git('rev-parse', '--show-toplevel');
if (top && !existsSync(join(top, '.research-worktree'))) writeFileSync(join(top, '.research-worktree'), 'Research worktree: coding-agent edits of protected files are refused here.\n');

function secContact(): string {
  const contact = readSecContact(Entry);
  if (!contact) throw new Error('No SEC contact is stored; run npm run keys:store-sec-contact with SEC_CONTACT_USER_AGENT set');
  return contact;
}

const writeJson = (file: string, value: unknown) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };

switch (command) {
  case 'universe': {
    if (!values.candidates || !values.eligibility) throw new Error('Name --candidates and --eligibility');
    const candidates = readFileSync(values.candidates, 'utf8').split(/\s+/).map(s => s.trim().toUpperCase()).filter(Boolean);
    const probe = JSON.parse(readFileSync(values.eligibility, 'utf8'));
    const getJson = createJsonGetter({ hosts: [SEC_ARCHIVE_HOST] });
    const tickers = tickerMap(await getJson(new URL(`https://${SEC_ARCHIVE_HOST}/files/company_tickers.json`), { 'user-agent': secContact() }));
    const { stocks, dropped } = buildUniverse(candidates, probe.eligibility, tickers);
    for (const item of dropped) console.log(`dropped ${item.symbol}: ${item.reason}`);
    const universe = parseUniverse({ format: 1, venue: probe.venue, eligibleAt: probe.at, stocks });
    const out = values.out ?? values.universe as string;
    writeJson(out, universe);
    console.log(`Wrote ${universe.stocks.length} stocks to ${out}`);
    break;
  }
  case 'edgar': {
    const universe = parseUniverse(JSON.parse(readFileSync(values.universe as string, 'utf8')));
    const days = Number(values.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('--days must be 1 to 365');
    const since = new Date(Date.now() - days * 86_400_000);
    const edgar = createEdgar({ getJson: createSubmissionsGetter(), getText: createTextGetter({ hosts: [SEC_ARCHIVE_HOST] }), contactUserAgent: secContact() });
    const filings: Form4Filing[] = [];
    const eightKs: EightKEvent[] = [];
    const failures: string[] = [];
    let otherIssuer = 0;
    for (const stock of universe.stocks) {
      try {
        const listed = await edgar.recentFilingsAndEightKs(stock, since);
        eightKs.push(...listed.eightKs);
        for (const filing of listed.filings.filter(f => f.form === '4' || f.form === '4/A')) {
          try { filings.push(await edgar.form4(filing)); } catch (error) {
            if (error instanceof OtherIssuerForm4Error) otherIssuer++;
            else failures.push(`${stock.symbol} ${filing.accession}: ${(error as Error).message}`);
          }
        }
      } catch (error) { failures.push(`${stock.symbol}: ${(error as Error).message}`); }
    }
    const found = clusters(withoutAmended(filings).flatMap(purchases), DEFAULT_CLUSTER_RULE);
    const out = values.out ?? values.signals as string;
    writeJson(out, { at: new Date().toISOString(), since: since.toISOString(), stocks: universe.stocks.length, form4s: filings.length, otherIssuerForm4s: otherIssuer, clusters: found, eightKs, failures });
    console.log(`${universe.stocks.length} stocks: ${filings.length} Form 4s (${otherIssuer} about another issuer skipped), ${found.length} purchase clusters, ${eightKs.length} 8-Ks, ${failures.length} failures; wrote ${out}`);
    for (const failure of failures.slice(0, 20)) console.log(`FAILED ${failure}`);
    break;
  }
  case 'run': {
    if (!values.dataset) throw new Error('Name the lab --dataset');
    const budgetUsd = Number(values['budget-usd']);
    if (!(budgetUsd > 0 && budgetUsd <= 3)) throw new Error('--budget-usd must be above 0 and at most the US$3 daily cap');
    const ledger = values['spend-ledger'] ?? (commonDir ? join(dirname(commonDir), 'data', 'risk.sqlite') : null);
    if (!ledger) throw new Error('Name the daily --spend-ledger');
    refuseRecordedIbkrStores([ledger]);
    const signals = JSON.parse(readFileSync(values.signals as string, 'utf8'));
    const universe = parseUniverse(JSON.parse(readFileSync(values.universe as string, 'utf8')));
    const costs = costsFor(universe.venue);
    const dataset = loadDataset(values.dataset);
    const journal = existsSync(values.journal as string) ? readJournal(values.journal as string) : [];
    const evidence = buildEvidence({ clusters: signals.clusters, eightKs: signals.eightKs, journal, dataset: {
      digest: dataset.digest, firstDate: dataset.manifest.firstDate, lastDate: dataset.manifest.lastDate, stocks: dataset.securities.length,
      delisted: dataset.securities.filter(s => s.delisted).length, survivorshipFree: dataset.manifest.survivorshipFree } });
    const riskStore = openRiskStore(ledger);
    try {
      const day = createSpendCap({ config: loadRiskConfig(), store: riskStore });
      const budget = runBudget(day, Math.round(budgetUsd * 1_000_000));
      const llm = loadLlmConfig();
      const routes = requireRoutes(llm, RESEARCH_ROLES);
      checkProviders(routes);
      checkFamilies(routes);
      const needsCodex = Object.values(routes).some(route => route.provider === 'codex-cli');
      const codex = needsCodex ? installedCodex() : null;
      const claude = Object.values(routes).some(route => route.provider === 'claude-cli') ? installedClaude() : null;
      if (needsCodex) {
        const state = await codexState(codex);
        if (state.state !== 'ready') throw new Error(state.note);
      }
      if (claude) {
        const state = await claudeState(claude);
        if (state.state !== 'ready') throw new Error(state.note);
      }
      const { call } = createLlmCaller({ routes, allowFableModels: llm.allowFableModels, spendCap: budget, readKey: credentialKeyReader(Entry),
        purposePrefix: 'research', timeoutMs: 300_000, maxOutputBytes: 64 * 1024, claudeProgram: claude, cliPrograms: codex ? { 'codex-cli': codex } : {} });
      const record = await runResearch({
        call, routes, budget, evidence, universe: universe.stocks.map(s => s.symbol), dataset, venue: universe.venue, costs,
        options: { ...DEFAULT_OPTIONS, assumedCosts: parseAssumptions(values.assume as string[]), seed: values.seed ?? `research-${isoWeek(new Date())}` },
        journalDir: values.journal as string, runsDir: values.runs as string, gitHead: git('rev-parse', 'HEAD'), now: () => new Date(),
      });
      printRun(record);
    } finally {
      riskStore.close();
    }
    break;
  }
  case 'status': {
    const dir = values.runs as string;
    const files = existsSync(dir) ? readdirSync(dir).filter(f => /^\d{4}-W\d{2}\.json$/.test(f)).sort() : [];
    if (files.length === 0) console.log(`No research run yet in ${dir}`);
    for (const file of files.slice(-8)) printRun(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    console.log(`This week is ${isoWeek(new Date())}${files.includes(`${isoWeek(new Date())}.json`) ? ', already claimed' : ', not yet claimed'}`);
    break;
  }
  default:
    console.log('Commands: universe, edgar, run, status');
    process.exitCode = command ? 1 : 0;
}

function printRun(record: RunRecord) {
  console.log(`${record.week} ${record.status}${record.stopReason ? ` (${record.stopReason})` : ''}: US$${(record.chargedMicros / 1e6).toFixed(4)} of US$${(record.budgetMicros / 1e6).toFixed(2)}, ${record.evidence.length} evidence items, ${Object.values(record.models).join(', ')}`);
  for (const o of record.outcomes) {
    console.log(`  ${o.hypothesis.title} [${o.hypothesis.kind}]: ${o.stage}${o.trial ? ` ${o.trial.id} ${o.trial.verdict}${o.trial.failed.length ? ` (${o.trial.failed.join(', ')})` : ''}` : ''}${o.detail ? ` - ${o.detail}` : ''}`);
    for (const line of o.sources) console.log(`    ${line}`);
  }
}
