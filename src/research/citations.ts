// Evidence-ID citations. Every item the research models are shown carries an id (e1, e2, ...); a
// model cites the ids behind each claim in brackets ([e3] or [e3, e7]); people read them numbered by
// first appearance with a list of sources. The style follows TradingAgents' citation contract, but a
// research answer must cite, and an id outside the evidence it was shown refuses the whole answer:
// an invented id is an invented source.

export type EvidenceKind = 'form4-cluster' | '8-k' | 'dataset' | 'prior-trial';

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  // The stock it is about, or null for the whole universe.
  symbol: string | null;
  // The latest date the item reflects.
  asOf: string;
  // Who produced it: SEC EDGAR, the lab dataset, or the research journal.
  source: string;
  // One line a model or a person reads.
  summary: string;
  // Where a person can check it: an SEC filing link or a journal record number.
  ref: string;
}

export class CitationError extends Error {}

const ID = /^e[1-9]\d{0,3}$/;
const GROUP = /\[\s*(e\d+(?:\s*[,;]\s*e\d+)*)\s*\]/g;

// The ids a text cites, each once, in the order they first appear.
export function citedIds(text: string): string[] {
  const ids = new Set<string>();
  for (const [, group] of text.matchAll(GROUP)) for (const id of group.split(/[,;]/)) ids.add(id.trim());
  return [...ids];
}

// The ids a text cites, after checking it cites at least one and only ids in the evidence shown.
export function checkCitations(text: string, evidence: readonly Pick<Evidence, 'id'>[], where: string): string[] {
  const known = new Set(evidence.map(item => item.id));
  const ids = citedIds(text);
  if (ids.length === 0) throw new CitationError(`${where} cites no evidence`);
  const unknown = ids.filter(id => !ID.test(id) || !known.has(id));
  if (unknown.length > 0) throw new CitationError(`${where} cites ${unknown.join(', ')}, which the evidence does not hold`);
  return ids;
}

export interface NumberedSource {
  n: number;
  evidence: Evidence;
}

// The texts with each cited id written as its source's number, numbered across all of them by first
// appearance, and the sources in that order. Call it only on texts checkCitations accepted.
export function numberCitations(texts: readonly string[], evidence: readonly Evidence[]): { texts: string[]; sources: NumberedSource[] } {
  const byId = new Map(evidence.map(item => [item.id, item]));
  const numbers = new Map<string, number>();
  for (const text of texts) for (const id of citedIds(text)) if (byId.has(id) && !numbers.has(id)) numbers.set(id, numbers.size + 1);
  const numbered = texts.map(text => text.replace(GROUP, (_, group: string) => {
    const ns = [...new Set(group.split(/[,;]/).map(id => numbers.get(id.trim())).filter((n): n is number => n !== undefined))];
    return `[${ns.join(', ')}]`;
  }));
  return { texts: numbered, sources: [...numbers].map(([id, n]) => ({ n, evidence: byId.get(id)! })) };
}

// "[1] SEC EDGAR, CBKM, as of 2025-12-24: 7 insiders bought ... (https://...)".
export function sourceLine({ n, evidence }: NumberedSource): string {
  return `[${n}] ${evidence.source}${evidence.symbol ? `, ${evidence.symbol}` : ''}, as of ${evidence.asOf}: ${evidence.summary} (${evidence.ref})`;
}
