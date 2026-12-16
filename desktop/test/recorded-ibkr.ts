import fs from "node:fs";
import path from "node:path";
import { ACCOUNT, ATT, FORD, GM, money, ownLot, setup } from "../../src/broker/adapters/ibkr/live-test-engine.ts";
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
