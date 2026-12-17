import fs from 'node:fs';
import path from 'node:path';
import { createSaxoBroker } from '../../src/broker/adapters/saxo/broker.ts';
import { createSaxoStandIn, type SaxoStandInOptions, type StandInDisclaimer } from '../../src/broker/adapters/saxo/stand-in.ts';
import { createSaxoTransport } from '../../src/broker/adapters/saxo/transport.ts';
import { saxoKey } from '../../src/broker/adapters/saxo/venue.ts';
import { openJournal } from '../../src/orders/journal.ts';

const AT = '2026-12-07T14:45:00.000Z';
const aapl = { uic: 211, symbol: 'AAPL', saxoSymbol: 'AAPL:xnas', description: 'Apple Inc.', exchangeId: 'XNAS', currency: 'USD', format: { Decimals: 2, TickSize: 0.01 } };
const vod = { uic: 2568, symbol: 'VOD.L', saxoSymbol: 'VOD:xlon', description: 'Vodafone Group PLC', exchangeId: 'LSE_SETS', currency: 'GBX', format: { Decimals: 2, TickSize: 0.05 } };
const barc = { uic: 1016, symbol: 'BARC.L', saxoSymbol: 'BARC:xlon', description: 'Barclays PLC', exchangeId: 'LSE_SETS', currency: 'GBX', format: { Decimals: 2, TickSize: 0.05 } };
const gm = { uic: 2011, symbol: 'GM', saxoSymbol: 'GM:xnys', description: 'General Motors', exchangeId: 'NYSE', currency: 'USD', format: { Decimals: 2, TickSize: 0.01 } };
const ko = { uic: 307, symbol: 'KO', saxoSymbol: 'KO:xnys', description: 'Coca-Cola Co.', exchangeId: 'NYSE', currency: 'USD', format: { Decimals: 2, TickSize: 0.01 } };
const instrumentOrder = (symbol: string, uic: number, price: number) => ({ symbol, instrument: saxoKey(uic), units: 1, limitRate: price,
  stopLossRate: price * 0.95, takeProfitRate: price * 1.1 });
const quote = (price: number, delay = 0) => ({ ask: price, bid: price - 0.05, lastTraded: price, delayedByMinutes: delay });
const legal = `<h2>Malaysian Ringgit declaration</h2><p>You are trading an instrument that may involve the Malaysian Ringgit.</p>
<p>Trading in foreign securities may expose you to movements in the exchange rate. Changes in currency rates can increase or reduce the value of your investment.</p>
<p>The investment can fall in value. You could receive less than you invested. Review settlement currency and market information before making a decision.</p>
<p>Orders are subject to the market's rules and to any restrictions that apply to the account. A pending order is not confirmation of execution.</p>
<p>A conversion charge may apply when trading an instrument in a currency different from the account currency. The conversion rate can change before settlement.</p>
<p>By accepting this notice, you confirm that you read and understood it. Acceptance of the disclaimer does not itself place an order.</p>
<p>End of disclaimer.</p>`;
function review(token: string, title: string, blocking = false): StandInDisclaimer {
  return { DisclaimerToken: token, Title: title, Body: blocking ? '<p>The account is not eligible to trade this instrument.</p>' : legal,
    IsBlocking: blocking, Conditions: blocking ? [] : [{ Type: 'Checkbox', Label: 'I have read and understood the disclaimer.' },
      { Type: 'UserInput', Label: 'Confirmation phrase', InputText: 'User disclaimer accepted' }],
    ResponseOptions: blocking ? [] : [{ Label: 'I Accept', ResponseType: 'Accepted' }],
  };
}

export async function recordedSaxo(root: string) {
  const data = path.join(root, 'data');
  const recordings = path.join(root, 'saxo-recordings');
  fs.mkdirSync(recordings);
  async function seed(mode: 'sim' | 'live', options: SaxoStandInOptions) {
    const folder = path.join(data, `data-saxo-${mode}`);
    fs.mkdirSync(folder, { recursive: true });
    const journal = openJournal(path.join(folder, 'orders.sqlite'), () => new Date(AT), { owner: `saxo-${mode}-recorded`, recoverOwnBook: true });
    let pacedMs = 0;
    const clock = { now: () => Date.parse(AT) + pacedMs, async sleep(ms: number) { pacedMs += ms; } };
    const accountKey = `recorded-saxo-${mode}-account`, clientKey = `recorded-saxo-${mode}-client`;
    const standOptions = { ...options, accountKey, clientKey, now: clock.now };
    const stand = createSaxoStandIn(standOptions);
    try {
      const send = createSaxoTransport({ environment: mode, standInOrigin: await stand.start(), liveOrdersArmed: true, clock });
      const read = async () => ({ accessToken: `recorded-saxo-seed-${mode}` });
      const broker = createSaxoBroker({ send, vault: { read, write: read }, environment: mode, accountKey, clientKey,
        accountMode: mode === 'live' ? 'isa' : 'general', now: clock.now });
      const primary = mode === 'live' ? instrumentOrder('VOD.L', 2568, 70) : instrumentOrder('AAPL', 211, 40);
      await journal.submitOpen(broker, primary);
      if (mode === 'live') {
        await journal.submitOpen(broker, instrumentOrder('BARC.L', 1016, 390));
        // The third IOC order returns an acceptance without a fill.
        standOptions.autoFillIocBuys = false;
        await journal.submitOpen(broker, instrumentOrder('KO', 307, 40));
      }
      await journal.reconcile(broker);
      const { nextOrderId, nextPositionId, openOrders, positions, closedPositions, auditActivities } = stand.state;
      return { nextOrderId, nextPositionId, openOrders, positions, closedPositions, auditActivities };
    } finally { journal.close(); await stand.close(); }
  }
  const simBroker = { instruments: [aapl, gm, ko], quotes: { 211: quote(40), 2011: quote(37), 307: quote(40) } };
  const liveBroker = { instruments: [vod, barc, ko], quotes: { 2568: quote(70), 1016: quote(390), 307: quote(40) },
    accountSubType: 'UKISA', currency: 'GBP', cashBalance: 1_000 };
  const simHistory = await seed('sim', simBroker);
  const liveHistory = await seed('live', liveBroker);
  const desktop = review('disc-desktop', 'Malaysian Ringgit declaration');
  const dashboard = review('disc-dashboard', 'Settlement notice');
  const blocking = review('disc-blocked', 'Trading restriction', true);
  function write(mode: 'sim' | 'live', body: object) {
    fs.writeFileSync(path.join(recordings, `${mode}.json`), JSON.stringify({ at: AT, ...body }));
  }
  write('sim', { broker: { ...simBroker, history: simHistory, disclaimers: { 211: [desktop], 2011: [dashboard], 307: [blocking] },
    precheckDisclaimers: { 211: [desktop.DisclaimerToken], 2011: [dashboard.DisclaimerToken], 307: [blocking.DisclaimerToken] } },
    prechecks: [instrumentOrder('AAPL', 211, 40), instrumentOrder('GM', 2011, 37), instrumentOrder('KO', 307, 40)] });
  write('live', { broker: { ...liveBroker, history: liveHistory } });
  return { args: ['--saxo', '--saxo-recordings', recordings, '--data', data], data, warningReplay() {
    write('sim', { broker: simBroker, oauth: { expiresIn: 20, refreshExpiresIn: 2 } });
    write('live', { broker: liveBroker, replies: [ { method: 'GET', path: '/port/v1/accounts/me', status: 403,
      body: { ErrorInfo: { ErrorCode: 'NotEnabledForTrading', Message: 'Not enabled for trading' } } } ] });
  }, delayedReplay() {
    write('live', { broker: { ...liveBroker, history: liveHistory, fxQuotes: { GBPUSD: { ...quote(1.27, 15), uic: 31 } } } });
  } };
}
