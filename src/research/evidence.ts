// The evidence pack one research run shows its models: insider purchase clusters, 8-K events, the
// dataset the lab will test on, and earlier hypotheses from the journal, each with an id to cite.
import type { EightKEvent } from '../news/eightk.ts';
import type { Cluster } from '../news/form4.ts';
import type { StoredRecord } from '../lab/journal.ts';
import type { Evidence } from './citations.ts';

export interface DatasetSummary {
  digest: string;
  firstDate: string | null;
  lastDate: string | null;
  stocks: number;
  delisted: number;
  survivorshipFree: boolean;
}

// Caps that keep the prompt, and so each call's worst-case cost, bounded whatever EDGAR returns.
export const MAX_CLUSTERS = 40;
export const MAX_EIGHT_KS = 60;
export const MAX_PRIOR_TRIALS = 20;

const usd = (value: number) => `US$${Math.round(value).toLocaleString('en-US')}`;

export function buildEvidence({ clusters, eightKs, dataset, journal }: {
  clusters: readonly Cluster[];
  eightKs: readonly EightKEvent[];
  dataset: DatasetSummary;
  journal: readonly StoredRecord[];
}): Evidence[] {
  const items: Omit<Evidence, 'id'>[] = [];
  items.push({
    kind: 'dataset', symbol: null, asOf: dataset.lastDate ?? 'unknown', source: 'Lab dataset',
    summary: `${dataset.stocks} stocks (${dataset.delisted} delisted) of daily bars from ${dataset.firstDate ?? '-'} to ${dataset.lastDate ?? '-'}${dataset.survivorshipFree ? '' : ', survivors only'}`,
    ref: `dataset ${dataset.digest.slice(0, 12)}`,
  });
  const newestClusters = [...clusters].sort((a, b) => b.to.localeCompare(a.to) || a.issuerCik.localeCompare(b.issuerCik)).slice(0, MAX_CLUSTERS);
  for (const c of newestClusters) {
    items.push({
      kind: 'form4-cluster', symbol: c.symbol, asOf: c.to, source: 'SEC EDGAR Form 4',
      summary: `${c.insiders.length} insiders bought ${usd(c.valueUsd)} of stock in the open market from ${c.from} to ${c.to}`,
      ref: c.accessions.map(a => `https://www.sec.gov/Archives/edgar/data/${c.issuerCik}/${a.replace(/-/g, '')}/`).join(' '),
    });
  }
  const newestEvents = [...eightKs].filter(e => e.categories.length > 0).sort((a, b) => b.filedOn.localeCompare(a.filedOn) || a.accession.localeCompare(b.accession)).slice(0, MAX_EIGHT_KS);
  for (const e of newestEvents) {
    items.push({
      kind: '8-k', symbol: e.symbol, asOf: e.filedOn, source: `SEC EDGAR ${e.form}`,
      summary: `items ${e.items.map(i => `${i.code} ${i.name}`).join('; ')}`,
      ref: e.url,
    });
  }
  for (const { record } of journal.slice(-MAX_PRIOR_TRIALS)) {
    const template = record.template as { id?: string; kind?: string } | undefined;
    items.push({
      kind: 'prior-trial', symbol: null, asOf: String(record.ts ?? '').slice(0, 10) || 'unknown', source: 'Research journal',
      summary: `${template?.kind ?? 'unknown'} template ${template?.id ?? '-'}: ${record.verdict}${Array.isArray(record.failed) && record.failed.length ? `, failed ${record.failed.join(', ')}` : ''}; ${String(record.hypothesis ?? '')}`.slice(0, 400),
      ref: `journal record ${record.seq}`,
    });
  }
  return items.map((item, i) => ({ id: `e${i + 1}`, ...item }));
}

// The pack as the models read it: one line per item, its id first.
export function renderEvidence(evidence: readonly Evidence[]): string {
  return evidence.map(e => `[${e.id}] ${e.kind} | ${e.symbol ?? 'all'} | ${e.asOf} | ${e.summary}`).join('\n');
}
