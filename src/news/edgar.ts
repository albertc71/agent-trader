import { createBudget, systemClock } from '../broker/transport.ts';
import type { Clock } from '../broker/transport.ts';
import type { GetJson } from './http.ts';
import type { FilingInput } from '../market/store.ts';

// SEC EDGAR's submissions API needs no key. The SEC allows at most 10 requests a second from one
// client; this client starts at most 5 a second, so delays in the network cannot bunch them past
// the SEC's limit. Its User-Agent names the tool only, with no personal details.

export const SEC_HOST = 'data.sec.gov';
export const SEC_PER_SECOND = 5;
export const SEC_USER_AGENT = 'agent-trader/0.1 (personal research tool)';

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : null;

export function parseSubmissions(answer: unknown, stock: { symbol: string; cik: number }, sinceDay: string): FilingInput[] {
  const body = record(answer);
  if (!body || Number(body.cik) !== stock.cik) throw new TypeError('EDGAR answered for another company');
  const recent = record(record(body.filings)?.recent);
  const accession = strings(recent?.accessionNumber);
  const filed = strings(recent?.filingDate);
  const accepted = strings(recent?.acceptanceDateTime);
  const form = strings(recent?.form);
  const document = strings(recent?.primaryDocument);
  const description = strings(recent?.primaryDocDescription);
  if (!accession || !filed || !accepted || !form || !document || !description ||
      ![filed, accepted, form, document, description].every(list => list.length === accession.length)) throw new TypeError('Incomplete EDGAR filings');
  const filings: FilingInput[] = [];
  for (let i = 0; i < accession.length; i++) {
    if (!/^\d{10}-\d{2}-\d{6}$/.test(accession[i]) || !/^\d{4}-\d{2}-\d{2}$/.test(filed[i]) || filed[i] < sinceDay) continue;
    filings.push({
      accession: accession[i],
      cik: stock.cik,
      symbol: stock.symbol,
      form: form[i],
      filedOn: filed[i],
      acceptedAt: Number.isFinite(Date.parse(accepted[i])) ? accepted[i] : null,
      description: description[i] !== '' ? description[i] : null,
      url: `https://www.sec.gov/Archives/edgar/data/${stock.cik}/${accession[i].replace(/-/g, '')}/${encodeURI(document[i])}`,
    });
  }
  return filings;
}

export function createEdgar({ getJson, clock = systemClock }: { getJson: GetJson; clock?: Clock }) {
  const budget = createBudget(SEC_PER_SECOND, clock, 1000);
  return {
    async recentFilings(stock: { symbol: string; cik: number }, since: Date): Promise<FilingInput[]> {
      if (!Number.isSafeInteger(stock.cik) || stock.cik <= 0) throw new TypeError('Invalid CIK');
      const url = new URL(`https://${SEC_HOST}/submissions/CIK${String(stock.cik).padStart(10, '0')}.json`);
      await budget.acquire();
      return parseSubmissions(await getJson(url, { 'user-agent': SEC_USER_AGENT }), stock, since.toISOString().slice(0, 10));
    },
  };
}

export type Edgar = ReturnType<typeof createEdgar>;
