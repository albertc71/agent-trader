// SEC Form 8-K current reports as structured events. EDGAR's submissions API lists each filing's
// item numbers (such as "2.02,9.01"), which the SEC assigns from the form's own sections, so the
// event's kind comes from the filer's declaration rather than from reading its text.

export const EIGHT_K_ITEMS: Readonly<Record<string, { name: string; category: EventCategory }>> = Object.freeze({
  '1.01': { name: 'Entry into a material definitive agreement', category: 'agreement' },
  '1.02': { name: 'Termination of a material definitive agreement', category: 'agreement' },
  '1.03': { name: 'Bankruptcy or receivership', category: 'distress' },
  '1.04': { name: 'Mine safety', category: 'other' },
  '1.05': { name: 'Material cybersecurity incident', category: 'distress' },
  '2.01': { name: 'Completion of acquisition or disposition of assets', category: 'corporate-action' },
  '2.02': { name: 'Results of operations and financial condition', category: 'results' },
  '2.03': { name: 'Creation of a direct financial obligation', category: 'financing' },
  '2.04': { name: 'Triggering events that accelerate a financial obligation', category: 'distress' },
  '2.05': { name: 'Costs of exit or disposal activities', category: 'restructuring' },
  '2.06': { name: 'Material impairments', category: 'restructuring' },
  '3.01': { name: 'Notice of delisting or failure to satisfy a listing rule', category: 'distress' },
  '3.02': { name: 'Unregistered sales of equity securities', category: 'financing' },
  '3.03': { name: 'Material modification to rights of security holders', category: 'corporate-action' },
  '4.01': { name: 'Change in certifying accountant', category: 'governance' },
  '4.02': { name: 'Non-reliance on previously issued financial statements', category: 'distress' },
  '5.01': { name: 'Change in control of registrant', category: 'corporate-action' },
  '5.02': { name: 'Departure or appointment of directors or officers', category: 'leadership' },
  '5.03': { name: 'Amendments to articles or bylaws; change in fiscal year', category: 'governance' },
  '5.04': { name: 'Temporary suspension of trading under employee benefit plans', category: 'governance' },
  '5.05': { name: 'Amendments to the code of ethics', category: 'governance' },
  '5.06': { name: 'Change in shell company status', category: 'corporate-action' },
  '5.07': { name: 'Submission of matters to a vote of security holders', category: 'governance' },
  '5.08': { name: 'Shareholder director nominations', category: 'governance' },
  '6.01': { name: 'ABS informational and computational material', category: 'other' },
  '6.02': { name: 'Change of servicer or trustee', category: 'other' },
  '6.03': { name: 'Change in credit enhancement', category: 'other' },
  '6.04': { name: 'Failure to make a required distribution', category: 'distress' },
  '6.05': { name: 'Securities Act updating disclosure', category: 'other' },
  '7.01': { name: 'Regulation FD disclosure', category: 'disclosure' },
  '8.01': { name: 'Other events', category: 'disclosure' },
  '9.01': { name: 'Financial statements and exhibits', category: 'exhibits' },
});

export type EventCategory =
  | 'agreement' | 'distress' | 'corporate-action' | 'results' | 'financing' | 'restructuring'
  | 'governance' | 'leadership' | 'disclosure' | 'exhibits' | 'other' | 'unknown';

export interface EightKItem {
  code: string;
  name: string;
  category: EventCategory;
}

export interface EightKEvent {
  accession: string;
  cik: number;
  symbol: string;
  form: '8-K' | '8-K/A';
  filedOn: string;
  reportDate: string | null;
  acceptedAt: string | null;
  items: EightKItem[];
  // The categories other than exhibits, which only attach documents to the other items.
  categories: EventCategory[];
  url: string;
}

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : null;

// An item number EDGAR lists but this table does not know is kept as unknown rather than dropped,
// so a new item the SEC adds still shows that something was filed.
export function itemsOf(list: string): EightKItem[] {
  return [...new Set(list.split(',').map(code => code.trim()).filter(code => code !== ''))].map(code =>
    Object.hasOwn(EIGHT_K_ITEMS, code) ? { code, ...EIGHT_K_ITEMS[code] } : { code, name: 'Item not in the 8-K form as known here', category: 'unknown' as const });
}

export function parseEightKs(answer: unknown, stock: { symbol: string; cik: number }, sinceDay: string): EightKEvent[] {
  const body = record(answer);
  if (!body || Number(body.cik) !== stock.cik) throw new TypeError('EDGAR answered for another company');
  const recent = record(record(body.filings)?.recent);
  const accession = strings(recent?.accessionNumber);
  const filed = strings(recent?.filingDate);
  const reported = strings(recent?.reportDate);
  const accepted = strings(recent?.acceptanceDateTime);
  const form = strings(recent?.form);
  const items = strings(recent?.items);
  const document = strings(recent?.primaryDocument);
  if (!accession || !filed || !accepted || !form || !items || !document ||
      ![filed, accepted, form, items, document].every(list => list.length === accession.length) || (reported && reported.length !== accession.length)) {
    throw new TypeError('Incomplete EDGAR filings');
  }
  const events: EightKEvent[] = [];
  for (let i = 0; i < accession.length; i++) {
    if (form[i] !== '8-K' && form[i] !== '8-K/A') continue;
    if (!/^\d{10}-\d{2}-\d{6}$/.test(accession[i]) || !/^\d{4}-\d{2}-\d{2}$/.test(filed[i]) || filed[i] < sinceDay) continue;
    const parsed = itemsOf(items[i]);
    events.push({
      accession: accession[i],
      cik: stock.cik,
      symbol: stock.symbol,
      form: form[i] as '8-K' | '8-K/A',
      filedOn: filed[i],
      reportDate: reported && /^\d{4}-\d{2}-\d{2}$/.test(reported[i]) ? reported[i] : null,
      acceptedAt: Number.isFinite(Date.parse(accepted[i])) ? accepted[i] : null,
      items: parsed,
      categories: [...new Set(parsed.map(item => item.category).filter(category => category !== 'exhibits'))],
      url: `https://www.sec.gov/Archives/edgar/data/${stock.cik}/${accession[i].replace(/-/g, '')}/${encodeURI(document[i])}`,
    });
  }
  return events;
}
