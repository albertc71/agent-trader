import fs from "node:fs";
import path from "node:path";
import { ACCOUNT, ATT, FORD, GM, ibkrDraft, money, ownLot, setup, US_OPEN } from "../../src/broker/adapters/ibkr/live-test-engine.ts";
import { ibkrKey } from "../../src/broker/adapters/ibkr/venue.ts";
import { noteSearchFlag } from "../../src/market/sessions.ts";

export async function recordedIbkr(root: string, t: { after(fn: () => unknown): void }) {
  const commission = 0.02;
  const stand = await setup(t, { commission });
  const engine = await stand.start();
  const position = await ownLot(stand, engine, 1);
  await ownLot(stand, engine, 1, ATT);
  // Two Gateway brackets have filled, and a third has not had its order status returned.
  const awaiting = await engine.journal.submitOpen(engine.broker,
    { symbol: GM.symbol, instrument: ibkrKey(GM.conId), units: 1, limitRate: 12, stopLossRate: 11.76, takeProfitRate: 12.48 });
  const at = new Date(stand.clock.now()).toISOString();
  for (const { symbol } of [FORD, ATT]) {
    const [instrument] = await engine.broker.search(symbol);
    noteSearchFlag(engine.marketStore, instrument, at);
  }
  const gateway = {
    summary: stand.summary,
    contracts: [FORD, ATT, GM],
    positions: stand.positions,
    quotes: stand.quotes,
    accountValues: await stand.standIn.gateway.accountValues(),
    whatIf: { commission, commissionCurrency: "USD" },
    ...stand.standIn.state,
  };
  await engine.close();
  const data = path.join(root, "data");
  fs.mkdirSync(data);
  fs.renameSync(stand.dataDir, path.join(data, `ibkr-live-${ACCOUNT}`));
  const recordings = path.join(root, "ibkr-recordings");
  fs.mkdirSync(recordings);
  fs.writeFileSync(path.join(recordings, "paper.json"), JSON.stringify({
    account: "DU0000001", managedAccounts: null, at, gateway: { summary: money("USD", "100000") },
  }));
  fs.writeFileSync(path.join(recordings, "live.json"), JSON.stringify({ account: ACCOUNT, managedAccounts: ACCOUNT, at, gateway }));
  return { positionId: position.positionId, awaitingId: awaiting.orderId, data, args: ["--ibkr", "--ibkr-recordings", recordings, "--data", data] };
}

export async function recordedIbkrPlan(root: string, t: { after(fn: () => unknown): void }, positionSharePct: number) {
  // The tiered US minimum rules out one US$12 share but permits four under the 1% cost limit.
  const commission = 0.35;
  const stand = await setup(t, { commission });
  const recordings = path.join(root, "ibkr-recordings");
  const data = path.join(root, "plan-data");
  fs.mkdirSync(recordings);
  const draft = ibkrDraft("F", new Date("2026-12-07T14:15:00.000Z"));
  const gateway = {
    contracts: [FORD], summary: stand.summary, quotes: { [FORD.conId]: stand.quotes[FORD.conId] },
    accountValues: await stand.standIn.gateway.accountValues(),
    whatIf: { commission, commissionCurrency: "USD" },
    bars: Object.fromEntries(await Promise.all(["1 day", "5 mins"].map(async barSizeSetting => [
      `${FORD.conId}:${barSizeSetting}`, await stand.standIn.gateway.historicalData({ contract: FORD, barSizeSetting, durationStr: "1 M" }),
    ]))),
  };
  const stock = { ...draft.stocks.F, positionSharePct };
  function at(ms: number) {
    gateway.quotes[FORD.conId] = { ...gateway.quotes[FORD.conId], sourceTimeMs: ms };
    fs.writeFileSync(path.join(recordings, "live.json"), JSON.stringify({ account: ACCOUNT, managedAccounts: ACCOUNT, at: new Date(ms).toISOString(), gateway,
      sessionPlans: { symbols: ["F"], draft: { market: "us", output: { marketView: draft.marketView, noTradeReasons: [], stocks: { F: stock } } } } }));
  }
  at(Date.parse(draft.generatedAt));
  return { args: ["--ibkr", "--ibkr-recordings", recordings, "--data", data],
    journal: path.join(data, `ibkr-live-${ACCOUNT}`, "orders.sqlite"), openMarket: () => at(US_OPEN) };
}
