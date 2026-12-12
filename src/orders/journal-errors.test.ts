// Intent: the follow-up on raw eToro error bodies, with the choice made on its review to keep
// eToro's error code when it is letters alone - the journal keeps an error answer's HTTP status and
// that code, never the rest of its body, which can echo the request, keys included. Rule: for every
// status from 300 to 599, whatever the body says, the intent and its events save "HTTP <status>",
// followed by eToro's errorCode only when that is 1 to 64 letters, and the error the journal was
// handed holds nothing else from the body.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { openJournal } from './journal.ts';
import { createEtoroBroker } from '../broker/adapters/etoro/broker.ts';
import { createTransport } from '../broker/adapters/etoro/transport.ts';
import { BrokerStatusError } from '../broker/errors.ts';
import { scriptedRequest } from '../broker/test-request.ts';
import type { Sent } from '../broker/test-request.ts';
import { AAPL, keys } from './test-journal.ts';

const LETTERS_64 = 'Unauthorized'.repeat(6).slice(0, 64);
const ERROR_BODIES: { name: string; code: string | null; body: (sent: Sent) => string; marks: (sent: Sent) => string[] }[] = [
  // eToro's answer to made-up keys on the Demo order route, read on 7 Dec 2026.
  { name: 'eToro refusal', code: 'Unauthorized', body: () => '{"errorCode":"Unauthorized","errorMessage":"Unauthorized"}', marks: () => ['errorCode', 'errorMessage'] },
  { name: 'request echo', code: 'InvalidRequest', marks: sent => [sent.headers['x-user-key'], sent.headers['x-request-id'], 'errorMessage'],
    body: sent => JSON.stringify({ errorCode: 'InvalidRequest', errorMessage: `Request ${sent.headers['x-request-id']} with key ${sent.headers['x-user-key']} refused: ${sent.body}` }) },
  { name: 'code echoing the key', code: null, marks: sent => [sent.headers['x-user-key'], 'InvalidKey'],
    body: sent => JSON.stringify({ errorCode: `InvalidKey ${sent.headers['x-user-key']}` }) },
  { name: 'code of 64 letters', code: LETTERS_64, body: () => JSON.stringify({ errorCode: LETTERS_64 }), marks: () => ['errorCode'] },
  { name: 'code of 65 letters', code: null, body: () => JSON.stringify({ errorCode: `${LETTERS_64}X` }), marks: () => [`${LETTERS_64}X`] },
  // A number, as eToro's order lookups give their own errorCode.
  { name: 'numeric code', code: null, body: () => '{"errorCode":0,"errorMessage":"Instrument 1001 is not tradable"}', marks: () => ['errorMessage', 'tradable'] },
  // nginx's default error page, as a gateway in front of a service sends it.
  { name: 'gateway page', code: null, marks: () => ['Bad Gateway', 'nginx'],
    body: () => '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n' },
];

test(`Formal verification (bounded, every status from 300 to 599 with each of ${ERROR_BODIES.length} error bodies): an eToro error answer reaches the journal as its status and a letters-only error code alone`, async () => {
  for (let status = 300; status <= 599; status++) {
    for (const shape of ERROR_BODIES) {
      const label = `HTTP ${status}, ${shape.name}`;
      const expected = shape.code === null ? `HTTP ${status}` : `HTTP ${status} ${shape.code}`;
      let marks: string[] = [];
      const { request } = scriptedRequest(sent => { marks = shape.marks(sent); return { status, body: shape.body(sent) }; });
      const broker = createEtoroBroker({ send: createTransport({ request }), vault: keys });
      let handed: unknown;
      const watched = { open: (...args: Parameters<typeof broker.open>) => broker.open(...args).catch(error => { handed = error; throw error; }) };
      const journal = openJournal(':memory:');
      const intent = await journal.submitOpen(watched, AAPL);
      assert.ok(handed instanceof BrokerStatusError && handed.status === status, label);
      const held = inspect(handed, { depth: null, maxStringLength: null });
      for (const mark of marks) assert.ok(!held.includes(mark), `${label}: the error holds ${mark}`);
      assert.equal(intent.detail, expected, label);
      assert.deepEqual(journal.events(intent.id).map(event => event.detail), [null, expected], label);
      journal.close();
    }
  }
});
