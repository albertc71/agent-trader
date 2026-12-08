// SEC Form 4 (statement of changes in beneficial ownership) read from its XML, and the insider
// purchase clusters the research plane uses as an event signal.
//
// Only code P - an open-market or private purchase of non-derivative stock - counts as a purchase.
// Awards (A), option exercises (M), gifts (G) and tax withholding (F) cost the insider nothing at
// market, and a sale (S) can be for any reason, so none of them is a buy signal. A purchase made
// under a 10b5-1 plan was scheduled in advance, so it is kept but marked and left out of clusters.

import { child, childrenNamed, parseXml, textAt } from './xml.ts';
import type { XmlElement } from './xml.ts';

export interface Form4Owner {
  cik: string | null;
  name: string;
  director: boolean;
  officer: boolean;
  officerTitle: string | null;
  tenPercentOwner: boolean;
}

export interface Form4Transaction {
  table: 'non-derivative' | 'derivative';
  security: string | null;
  date: string;
  code: string;
  shares: number | null;
  pricePerShare: number | null;
  acquired: boolean | null;
  ownedAfter: number | null;
  direct: boolean | null;
}

export interface Form4Filing {
  accession: string;
  documentType: '4' | '4/A';
  periodOfReport: string | null;
  issuer: { cik: string; name: string | null; symbol: string | null };
  owners: Form4Owner[];
  // Rule 10b5-1(c) box, present from schema X0508 on; null on older filings, which had none.
  plan10b51: boolean | null;
  transactions: Form4Transaction[];
}

export class Form4Error extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const flag = (value: string | null) => value === '1' || value === 'true';
const flagOrNull = (value: string | null) => (value === null ? null : flag(value));

function amount(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function transaction(element: XmlElement, table: Form4Transaction['table']): Form4Transaction {
  const date = textAt(element, 'transactionDate', 'value');
  const code = textAt(element, 'transactionCoding', 'transactionCode');
  if (!date || !DATE.test(date)) throw new Form4Error('A transaction has no readable date');
  if (!code || !/^[A-Z]$/.test(code)) throw new Form4Error('A transaction has no readable code');
  const acquired = textAt(element, 'transactionAmounts', 'transactionAcquiredDisposedCode', 'value');
  const direct = textAt(element, 'ownershipNature', 'directOrIndirectOwnership', 'value');
  return {
    table,
    security: textAt(element, 'securityTitle', 'value'),
    date,
    code,
    shares: amount(textAt(element, 'transactionAmounts', 'transactionShares', 'value')),
    pricePerShare: amount(textAt(element, 'transactionAmounts', 'transactionPricePerShare', 'value')),
    acquired: acquired === 'A' ? true : acquired === 'D' ? false : null,
    ownedAfter: amount(textAt(element, 'postTransactionAmounts', 'sharesOwnedFollowingTransaction', 'value')),
    direct: direct === 'D' ? true : direct === 'I' ? false : null,
  };
}

export function parseForm4(xml: string, accession: string): Form4Filing {
  if (!/^\d{10}-\d{2}-\d{6}$/.test(accession)) throw new Form4Error('Invalid accession number');
  const doc = parseXml(xml);
  if (doc.name !== 'ownershipDocument') throw new Form4Error('Not an SEC ownership document');
  const documentType = textAt(doc, 'documentType');
  if (documentType !== '4' && documentType !== '4/A') throw new Form4Error(`Ownership document type ${documentType ?? 'missing'} is not a Form 4`);
  const issuerCik = textAt(doc, 'issuer', 'issuerCik');
  if (!issuerCik || !/^\d{1,10}$/.test(issuerCik)) throw new Form4Error('The issuer has no CIK');
  const owners = childrenNamed(doc, 'reportingOwner').map(owner => {
    const relation = child(owner, 'reportingOwnerRelationship');
    const name = textAt(owner, 'reportingOwnerId', 'rptOwnerName');
    if (!name) throw new Form4Error('A reporting owner has no name');
    return {
      cik: textAt(owner, 'reportingOwnerId', 'rptOwnerCik'),
      name,
      director: flag(textAt(relation, 'isDirector')),
      officer: flag(textAt(relation, 'isOfficer')),
      officerTitle: textAt(relation, 'officerTitle'),
      tenPercentOwner: flag(textAt(relation, 'isTenPercentOwner')),
    };
  });
  if (owners.length === 0) throw new Form4Error('The filing names no reporting owner');
  const period = textAt(doc, 'periodOfReport');
  return {
    accession,
    documentType,
    periodOfReport: period && DATE.test(period) ? period : null,
    issuer: { cik: String(Number(issuerCik)), name: textAt(doc, 'issuer', 'issuerName'), symbol: textAt(doc, 'issuer', 'issuerTradingSymbol') },
    owners,
    plan10b51: flagOrNull(textAt(doc, 'aff10b5One')),
    transactions: [
      ...childrenNamed(child(doc, 'nonDerivativeTable'), 'nonDerivativeTransaction').map(t => transaction(t, 'non-derivative')),
      ...childrenNamed(child(doc, 'derivativeTable'), 'derivativeTransaction').map(t => transaction(t, 'derivative')),
    ],
  };
}

export interface Purchase {
  accession: string;
  issuerCik: string;
  symbol: string | null;
  owner: string;
  role: string;
  date: string;
  shares: number;
  valueUsd: number;
  plan10b51: boolean;
}

function role(owner: Form4Owner): string {
  const parts = [owner.officer ? (owner.officerTitle ?? 'officer') : null, owner.director ? 'director' : null, owner.tenPercentOwner ? '10% owner' : null].filter(Boolean);
  return parts.length ? parts.join(', ') : 'other';
}

// Every open-market purchase in the filing: code P, non-derivative, acquired, with shares and a price.
// A joint filing by several owners reports one set of transactions for all of them, so it is
// attributed to the first owner named, the one who signed it in.
export function purchases(filing: Form4Filing): Purchase[] {
  return filing.transactions
    .filter(t => t.table === 'non-derivative' && t.code === 'P' && t.acquired !== false && t.shares !== null && t.shares > 0 && t.pricePerShare !== null && t.pricePerShare > 0)
    .map(t => ({
      accession: filing.accession,
      issuerCik: filing.issuer.cik,
      symbol: filing.issuer.symbol,
      owner: filing.owners[0].name,
      role: role(filing.owners[0]),
      date: t.date,
      shares: t.shares!,
      valueUsd: Math.round(t.shares! * t.pricePerShare! * 100) / 100,
      plan10b51: filing.plan10b51 === true,
    }));
}

// A Form 4/A replaces a Form 4 filed wrongly, often under another insider's name: real filings show
// one insider's purchase first filed as a 4 under a colleague, then refiled as a 4/A with the same
// transactions. Counting both would invent a second buyer, so a 4 whose purchases for the issuer
// exactly match a 4/A's (date, shares, price, direct or indirect) is dropped in its favour. The
// XML does not say which filing an amendment replaces, so the match on transactions is the link.
export function withoutAmended(filings: readonly Form4Filing[]): Form4Filing[] {
  const signature = (filing: Form4Filing) => filing.transactions
    .filter(t => t.table === 'non-derivative' && t.code === 'P')
    .map(t => `${t.date}|${t.shares}|${t.pricePerShare}|${t.direct}`).sort().join(';');
  const amended = new Set(filings.filter(f => f.documentType === '4/A' && signature(f) !== '').map(f => `${f.issuer.cik}#${signature(f)}`));
  return filings.filter(f => f.documentType === '4/A' || !amended.has(`${f.issuer.cik}#${signature(f)}`));
}

export interface ClusterRule {
  // Purchases by at least this many different insiders...
  minInsiders: number;
  // ...on trade dates no more than this many calendar days apart...
  windowDays: number;
  // ...adding up to at least this many US dollars.
  minValueUsd: number;
}

export const DEFAULT_CLUSTER_RULE: ClusterRule = Object.freeze({ minInsiders: 2, windowDays: 14, minValueUsd: 10_000 });

export interface Cluster {
  issuerCik: string;
  symbol: string | null;
  from: string;
  to: string;
  insiders: string[];
  valueUsd: number;
  accessions: string[];
}

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

// Purchase clusters per issuer: for each purchase taken as the window's first day, the purchases
// within windowDays after it. Overlapping windows of the same issuer merge into one cluster when
// they share a purchase, so one burst of buying is reported once. 10b5-1 plan purchases are left out.
export function clusters(all: readonly Purchase[], rule: ClusterRule = DEFAULT_CLUSTER_RULE): Cluster[] {
  const out: Cluster[] = [];
  const byIssuer = new Map<string, Purchase[]>();
  for (const p of all) if (!p.plan10b51) byIssuer.set(p.issuerCik, [...(byIssuer.get(p.issuerCik) ?? []), p]);
  for (const [issuerCik, list] of [...byIssuer].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date) || a.accession.localeCompare(b.accession));
    let current: Purchase[] | null = null;
    const flush = () => {
      if (!current) return;
      const insiders = [...new Set(current.map(p => p.owner))].sort();
      const valueUsd = Math.round(current.reduce((sum, p) => sum + p.valueUsd, 0) * 100) / 100;
      if (insiders.length >= rule.minInsiders && valueUsd >= rule.minValueUsd) {
        out.push({ issuerCik, symbol: current[0].symbol, from: current[0].date, to: current[current.length - 1].date, insiders, valueUsd, accessions: [...new Set(current.map(p => p.accession))] });
      }
      current = null;
    };
    for (let start = 0; start < sorted.length; start++) {
      const window = sorted.filter(p => dayNumber(p.date) >= dayNumber(sorted[start].date) && dayNumber(p.date) - dayNumber(sorted[start].date) <= rule.windowDays);
      if (new Set(window.map(p => p.owner)).size < rule.minInsiders) continue;
      if (current && window.some(p => current!.includes(p))) current = [...new Set([...current, ...window])].sort((a, b) => a.date.localeCompare(b.date) || a.accession.localeCompare(b.accession));
      else { flush(); current = window; }
    }
    flush();
  }
  return out;
}
