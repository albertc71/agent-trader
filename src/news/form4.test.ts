// Intent: the approved Phase 3 scope - structured US SEC Form 4 XML signals built from open-market
// insider purchase clusters. Fixtures are real SEC filings (src/fixtures/form4/README.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { clusters, parseForm4, purchases, withoutAmended } from './form4.ts';
import { parseXml } from './xml.ts';

const dir = new URL('../fixtures/form4/', import.meta.url);
const read = (accession: string) => parseForm4(readFileSync(new URL(`${accession}.xml`, dir), 'utf8'), accession);
const all = readdirSync(dir).filter(name => name.endsWith('.xml')).map(name => read(name.slice(0, -4)));

test('Spec Form 4: a purchase keeps its owner role, code, shares, price and ownership', () => {
  const gme = read('0000921895-26-002531');
  assert.equal(gme.documentType, '4');
  assert.deepEqual(gme.issuer, { cik: '1326380', name: 'GameStop Corp.', symbol: 'GME' });
  assert.deepEqual(gme.owners.map(o => [o.name, o.director, o.officer, o.officerTitle, o.tenPercentOwner]), [['Cohen Ryan', true, true, 'President, CEO and Chairman', false]]);
  assert.equal(gme.plan10b51, false);
  assert.deepEqual(purchases(gme), [{
    accession: '0000921895-26-002531', issuerCik: '1326380', symbol: 'GME', owner: 'Cohen Ryan', role: 'President, CEO and Chairman, director',
    date: '2026-09-10', shares: 1_000_000, valueUsd: 20_375_900, plan10b51: false,
  }]);
});

test('Spec Form 4: sales, option exercises and awards are not purchases', () => {
  const snow = read('0001640147-22-000110');
  assert.deepEqual([...new Set(snow.transactions.map(t => t.code))].sort(), ['M', 'S']);
  assert.deepEqual(purchases(snow), []);
  const vrtx = read('0001209191-20-055264');
  assert.equal(vrtx.plan10b51, null);
  assert.deepEqual(vrtx.transactions.map(t => [t.table, t.code]), [['derivative', 'A']]);
  assert.deepEqual(purchases(vrtx), []);
});

test('Spec Form 4 clusters: nine CBKM insider buys in December 2025 form one cluster of seven insiders', () => {
  const found = clusters(withoutAmended(all).flatMap(purchases));
  assert.deepEqual(found, [{
    issuerCik: '1006830', symbol: 'CBKM', from: '2025-12-05', to: '2025-12-24',
    insiders: ['Bickerton David R', 'Goris Bradley', 'Lober Ralph J II', 'Mikes Suzanne N', 'PADEN FRANK L', 'Parkinson John W', 'WILLIAMS DEREK G'],
    // 300 x 23.38 + 200 x 23.3239 + 300 x 23.30 + 500 x 24 + 90 x 23.90 + 150 x 24.20
    // + 233.9114 x 23.9645 + 100 x 24.10 + 250 x 24.10, each rounded to the cent.
    valueUsd: 50_490.35,
    accessions: ['0001437749-25-037044', '0001437749-25-037394', '0001437749-25-037403', '0001437749-25-037831', '0001437749-25-037834', '0001437749-25-038246', '0001437749-25-038662', '0001437749-25-038794'],
  }]);
});

test('Spec Form 4 clusters: a purchase refiled as a 4/A under the right insider counts once', () => {
  const pair = [read('0001437749-26-017938'), read('0001437749-26-017995')];
  assert.equal(clusters(pair.flatMap(purchases)).length, 1, 'without the amendment rule the two filings look like two buyers');
  assert.deepEqual(withoutAmended(pair).map(f => f.accession), ['0001437749-26-017995']);
  assert.deepEqual(clusters(withoutAmended(pair).flatMap(purchases)), []);
});

test('Spec Form 4 clusters: five insiders with code M on one day are no cluster', () => {
  const batch = ['0001437749-26-022442', '0001437749-26-022443', '0001437749-26-022444', '0001437749-26-022445', '0001437749-26-022446'].map(read);
  assert.equal(new Set(batch.map(f => f.owners[0].name)).size, 5);
  assert.deepEqual(clusters(batch.flatMap(purchases)), []);
});

test('Spec Form 4 clusters: purchases under a 10b5-1 plan are left out', () => {
  const cbkm = withoutAmended(all).flatMap(purchases).filter(p => p.issuerCik === '1006830');
  const planned = cbkm.map(p => ({ ...p, plan10b51: true }));
  assert.deepEqual(clusters(planned), []);
});

test('Spec Form 4 XML: a document type declaration or an unknown entity is refused', () => {
  const gme = readFileSync(new URL('0000921895-26-002531.xml', dir), 'utf8');
  assert.throws(() => parseForm4(gme.replace('<ownershipDocument>', '<!DOCTYPE x [<!ENTITY a "b">]><ownershipDocument>'), '0000921895-26-002531'), /document type declaration/);
  assert.throws(() => parseForm4(gme.replace('GameStop Corp.', 'GameStop &ext;'), '0000921895-26-002531'), /predefined entities/);
  assert.equal(parseXml('<a x="1 &amp; 2">&#65;&lt;<![CDATA[<b>]]></a>').text, 'A<<b>');
  assert.throws(() => parseXml('<a><b></a></b>'), /does not match/);
  assert.throws(() => parseForm4(gme.replace('<documentType>4</documentType>', '<documentType>3</documentType>'), '0000921895-26-002531'), /not a Form 4/);
});
