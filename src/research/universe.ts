// The research universe: 50 to 200 US stocks, each one the venue said it can open, with the SEC
// central index key EDGAR addresses it by. Eligibility is read first, by a read-only probe in the
// main checkout (npm run probe:universe); the research worktree only reads the probe's answer.
import type { Eligibility } from '../broker/adapter.ts';

export const MIN_UNIVERSE = 50;
export const MAX_UNIVERSE = 200;

export interface UniverseStock {
  symbol: string;
  cik: number;
  name: string;
}

export interface Universe {
  format: 1;
  venue: string;
  // When the venue answered the eligibility probe.
  eligibleAt: string;
  stocks: UniverseStock[];
}

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;

export function parseUniverse(value: unknown): Universe {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!raw || raw.format !== 1 || typeof raw.venue !== 'string' || typeof raw.eligibleAt !== 'string' || !Number.isFinite(Date.parse(raw.eligibleAt)) || !Array.isArray(raw.stocks)) {
    throw new TypeError('A universe file needs format 1, venue, eligibleAt and stocks');
  }
  const seen = new Set<string>();
  const stocks = raw.stocks.map((item, i) => {
    const s = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    if (typeof s.symbol !== 'string' || !SYMBOL.test(s.symbol) || !Number.isSafeInteger(s.cik) || (s.cik as number) <= 0 || typeof s.name !== 'string') {
      throw new TypeError(`Universe stock ${i + 1} needs a US symbol, a CIK and a name`);
    }
    if (seen.has(s.symbol)) throw new TypeError(`Universe lists ${s.symbol} twice`);
    seen.add(s.symbol);
    return { symbol: s.symbol, cik: s.cik as number, name: s.name };
  });
  if (stocks.length < MIN_UNIVERSE || stocks.length > MAX_UNIVERSE) throw new RangeError(`A research universe holds ${MIN_UNIVERSE} to ${MAX_UNIVERSE} stocks, not ${stocks.length}`);
  return { format: 1, venue: raw.venue, eligibleAt: raw.eligibleAt, stocks };
}

// SEC's company_tickers.json: {"0": {"cik_str": 320193, "ticker": "AAPL", "title": "Apple Inc."}, ...}.
export function tickerMap(answer: unknown): Map<string, { cik: number; name: string }> {
  const rows = answer && typeof answer === 'object' && !Array.isArray(answer) ? Object.values(answer as Record<string, unknown>) : null;
  if (!rows || rows.length === 0) throw new TypeError('The SEC ticker list is empty or unreadable');
  const map = new Map<string, { cik: number; name: string }>();
  for (const row of rows) {
    const r = row as Record<string, unknown>;
    if (typeof r.ticker === 'string' && Number.isSafeInteger(r.cik_str) && typeof r.title === 'string' && !map.has(r.ticker.toUpperCase())) {
      map.set(r.ticker.toUpperCase(), { cik: r.cik_str as number, name: r.title });
    }
  }
  return map;
}

export interface Built {
  stocks: UniverseStock[];
  dropped: { symbol: string; reason: string }[];
}

// Keeps each candidate the venue can open and the SEC lists, in the candidates' order, at most
// MAX_UNIVERSE; parseUniverse then refuses a list under MIN_UNIVERSE.
export function buildUniverse(candidates: readonly string[], eligibility: readonly Eligibility[], tickers: Map<string, { cik: number; name: string }>): Built {
  const answers = new Map(eligibility.map(e => [e.symbol, e]));
  const stocks: UniverseStock[] = [];
  const dropped: Built['dropped'] = [];
  for (const symbol of [...new Set(candidates)]) {
    const answer = answers.get(symbol);
    const listed = tickers.get(symbol.replace('.', '-')) ?? tickers.get(symbol);
    if (!answer) dropped.push({ symbol, reason: 'the venue gave no eligibility answer' });
    else if (!answer.canOpen) dropped.push({ symbol, reason: 'the venue cannot open it' });
    else if (!listed) dropped.push({ symbol, reason: 'the SEC ticker list does not have it' });
    else stocks.push({ symbol, cik: listed.cik, name: listed.name });
  }
  return { stocks: stocks.slice(0, MAX_UNIVERSE), dropped };
}
