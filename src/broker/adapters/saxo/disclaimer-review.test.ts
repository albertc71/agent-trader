import assert from 'node:assert/strict';
import test from 'node:test';
import { createSaxoBroker } from './broker.ts';
import { createSaxoDisclaimerReview } from './disclaimer-review.ts';
import { createSaxoStandIn, type StandInDisclaimer } from './stand-in.ts';
import { createSaxoTransport } from './transport.ts';

const credentials = { accessToken: 'recorded-saxo-access-token' };
const terms: StandInDisclaimer = {
  DisclaimerToken: '2G9VK5aCtPCF5mfS+7F0/CAw=', Title: 'Terms and Conditions',
  Body: '<h2>Terms and Conditions</h2><p>Read this notice before trading.</p>', IsBlocking: false,
  Conditions: [{ Label: 'I understand the conditions', Type: 'Checkbox' },
    { Label: 'User input', Type: 'UserInput', InputText: 'User disclaimer accepted' }],
  ResponseOptions: [{ Label: 'I Accept', ResponseType: 'Accepted' }],
};

// The approved desktop part requires valid operator acceptance before a single actual POST, including refusals.
test('Saxo review gates every combination of blocking, reading, explicit acceptance and required conditions', async t => {
  const stand = createSaxoStandIn({ precheckDisclaimers: { 211: [terms.DisclaimerToken] }, disclaimers: { 211: [terms] } });
  const origin = await stand.start();
  t.after(() => stand.close());
  let at = Date.parse('2026-12-07T14:45:00Z');
  const clock = { now: () => at, async sleep(ms: number) { at += ms; } };
  const send = createSaxoTransport({ standInOrigin: origin, operatorDisclaimerResponses: true, clock });
  const review = createSaxoDisclaimerReview(send, clock.now);
  const broker = createSaxoBroker({ send, vault: { read: async () => credentials, write: async () => credentials }, observeDisclaimers: review.receive });
  const order = { symbol: 'AAPL', instrument: 'saxo:211' as const, units: 1, limitRate: 40, stopLossRate: 38, takeProfitRate: 44 };
  const posts = () => stand.state.requests.filter(req => req.method === 'POST' && req.path === '/dm/v2/disclaimers');
  await assert.rejects(() => broker.quoteCosts(order), /PreTradeDisclaimers/);
  assert.equal(posts().length, 0);
  assert.equal(review.list()[0]?.body, terms.Body);
  review.dismiss(review.list()[0]?.id);
  assert.equal(posts().length, 0);
  assert.equal(review.list().length, 0);

  // Give every combination an independent operator review; the same broker token is consumed only once at Saxo.
  for (let mask = 0; mask < 32; mask++) {
    const [blocking, readToEnd, clicked, checked, typed] = [1, 2, 4, 8, 16].map(bit => !!(mask & bit));
    const isolated = createSaxoDisclaimerReview(send, clock.now);
    isolated.receive({ Data: [{ ...terms, IsBlocking: blocking }] }, 'ctx-pre-211', [terms.DisclaimerToken], credentials);
    const id = isolated.list()[0]?.id;
    assert.ok(id);
    const answer = { id, readToEnd, confirm: clicked ? 'accept' : 'dismiss', checks: [checked], userInput: typed ? 'User disclaimer accepted' : 'user disclaimer accepted' };
    const before = posts().length;
    if (mask === 30) {
      const first = isolated.accept(answer);
      await assert.rejects(() => isolated.accept(answer), /cannot be accepted/);
      await first;
      assert.deepEqual(posts().at(-1)?.body, {
        DisclaimerContext: 'ctx-pre-211', DisclaimerToken: '2G9VK5aCtPCF5mfS+7F0/CAw=', ResponseType: 'Accepted', UserInput: 'User disclaimer accepted',
      });
    } else await assert.rejects(() => isolated.accept(answer), /cannot be accepted|required conditions/);
    assert.equal(posts().length, before + (mask === 30 ? 1 : 0), `mask ${mask}`);
  }
  const expired = createSaxoDisclaimerReview(send, clock.now);
  expired.receive({ Data: [terms] }, 'ctx-pre-211', [terms.DisclaimerToken], credentials);
  const id = expired.list()[0]?.id;
  at += 600_000;
  await assert.rejects(() => expired.accept({ id, readToEnd: true, confirm: 'accept', checks: [true], userInput: 'User disclaimer accepted' }), /cannot be accepted/);
  assert.equal(posts().length, 1);
  assert.equal(stand.state.requests.filter(req => req.path === '/trade/v2/orders').length, 0);
});
