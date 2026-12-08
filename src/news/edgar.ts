import { createBudget, systemClock } from '../broker/budget.ts';
import type { Clock } from '../broker/budget.ts';
import type https from 'node:https';
import { createJsonGetter } from './http.ts';
import type { GetJson, GetText } from './http.ts';
import type { FilingInput } from '../market/store.ts';
import { parseEightKs } from './eightk.ts';
import type { EightKEvent } from './eightk.ts';
import { parseForm4 } from './form4.ts';
import type { Form4Filing } from './form4.ts';

// SEC EDGAR's submissions API needs no key. The SEC allows at most 10 requests a second from one
// client; this client starts at most 5 a second, so delays in the network cannot bunch them past
// the SEC's limit. Its User-Agent names the tool only, with no personal details.

export const SEC_HOST = 'data.sec.gov';
export const SEC_PER_SECOND = 5;
export const SEC_USER_AGENT = 'agent-trader/0.1 (personal research tool)';

// A submissions answer lists a company's last thousand or so filings; JPMorgan's (CIK 19617), full of
// structured-note prospectuses, measured 4.43 MB on 7 Dec 2026, past the feeds' 4 MB default.
const SEC_SUBMISSIONS_MAX_BYTES = 16 * 1_048_576;

// Every reader of submissions answers builds its getter here, so none falls back to the feeds' 4 MB
// default and loses a heavy filer's filing list.
export function createSubmissionsGetter(request?: typeof https.request): GetJson {
  return createJsonGetter({ hosts: [SEC_HOST], maxBytes: SEC_SUBMISSIONS_MAX_BYTES, request });
}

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

// Filing documents live on www.sec.gov/Archives, which refuses a User-Agent that names no contact.
export const SEC_ARCHIVE_HOST = 'www.sec.gov';

export class SecContactMissingError extends Error {
  constructor() {
    super('www.sec.gov/Archives refuses requests without a contact User-Agent; store one with npm run keys:store-sec-contact');
    this.name = 'SecContactMissingError';
  }
}

// A company's filing list also holds the Form 4s it filed as an insider of another company, such as a
// bank's 10% holdings; those name the other company as issuer and say nothing about this one.
export class OtherIssuerForm4Error extends Error {
  constructor(accession: string) {
    super(`Form 4 ${accession} names another issuer`);
    this.name = 'OtherIssuerForm4Error';
  }
}

// The address of a Form 4's raw XML. EDGAR's primaryDocument for an ownership filing names its
// rendered view, such as xslF345X06/form4.xml; the XML the filer sent sits beside it without the
// stylesheet folder.
export function form4XmlUrl(filing: Pick<FilingInput, 'cik' | 'accession' | 'url'>): URL {
  const url = new URL(filing.url);
  const folder = `/Archives/edgar/data/${filing.cik}/${filing.accession.replace(/-/g, '')}/`;
  if (url.hostname !== SEC_ARCHIVE_HOST || !url.pathname.startsWith(folder)) throw new TypeError('The filing link is not in its own EDGAR folder');
  const document = url.pathname.slice(folder.length).replace(/^xsl[^/]+\//, '');
  if (!/^[A-Za-z0-9._-]+\.xml$/.test(document)) throw new TypeError('The filing has no XML document');
  return new URL(`https://${SEC_ARCHIVE_HOST}${folder}${document}`);
}

const cikUrl = (cik: number) => {
  if (!Number.isSafeInteger(cik) || cik <= 0) throw new TypeError('Invalid CIK');
  return new URL(`https://${SEC_HOST}/submissions/CIK${String(cik).padStart(10, '0')}.json`);
};

// One rate budget covers both SEC hosts: the SEC's 10-a-second limit is per client, not per host.
export function createEdgar({ getJson, getText, contactUserAgent = null, clock = systemClock }: { getJson: GetJson; getText?: GetText; contactUserAgent?: string | null; clock?: Clock }) {
  const budget = createBudget(SEC_PER_SECOND, clock, 1000);
  const submissions = async (cik: number) => {
    const url = cikUrl(cik);
    await budget.acquire();
    return getJson(url, { 'user-agent': SEC_USER_AGENT });
  };
  return {
    async recentFilings(stock: { symbol: string; cik: number }, since: Date): Promise<FilingInput[]> {
      return parseSubmissions(await submissions(stock.cik), stock, since.toISOString().slice(0, 10));
    },
    // One submissions read gives both the filing list and its 8-K items.
    async recentFilingsAndEightKs(stock: { symbol: string; cik: number }, since: Date): Promise<{ filings: FilingInput[]; eightKs: EightKEvent[] }> {
      const answer = await submissions(stock.cik);
      const day = since.toISOString().slice(0, 10);
      return { filings: parseSubmissions(answer, stock, day), eightKs: parseEightKs(answer, stock, day) };
    },
    async form4(filing: FilingInput): Promise<Form4Filing> {
      if (filing.form !== '4' && filing.form !== '4/A') throw new TypeError(`Filing ${filing.accession} is a ${filing.form}, not a Form 4`);
      if (!contactUserAgent || !getText) throw new SecContactMissingError();
      const url = form4XmlUrl(filing);
      await budget.acquire();
      const parsed = parseForm4(await getText(url, { 'user-agent': contactUserAgent }), filing.accession);
      if (Number(parsed.issuer.cik) !== filing.cik) throw new OtherIssuerForm4Error(filing.accession);
      return parsed;
    },
  };
}

export type EdgarClient = ReturnType<typeof createEdgar>;
// The market poller and trading loop read filing lists only.
export type Edgar = Pick<EdgarClient, 'recentFilings'>;
