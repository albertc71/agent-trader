# Interactive Brokers desktop replay

Run the IBKR engine cards in their own desktop window, apart from the eToro app:

```sh
npm run desktop -- --ibkr --ibkr-recordings <recordings-folder> --data <scratch-folder>
```

An installed desktop app accepts the same arguments. `--ibkr` by itself shows the two cards without starting either engine. A replay needs an explicit scratch folder: do not use an existing engine's data folder. The app keeps each replay's orders, fills, risk switches and Live approvals in a separate store for its engine and recorded account under that scratch folder. Closing the window stops both engines and releases their locks.

The recordings folder contains `paper.json`, `live.json`, or both. A recording has an `account` (paper `DU…` or live `U…`), the `managedAccounts` reply (`null` if the recording has no signed-in Gateway session), and `gateway`, an object holding the stand-in's recorded replies. An optional ISO `at` sets the starting time for replaying market hours. For example, this Paper recording reproduces a refused connection:

```json
{"account":"DU0000001","managedAccounts":null,"gateway":{}}
```

For a confirmed session, `managedAccounts` contains the one expected account and `gateway` supplies its replies, such as `summary`, `positions`, `statuses` and `executions`. Use only recordings without customer data. The cards render the actual session supervisor state, including **Sign in to IB Gateway** when reproduced by the recording. The app does not sign in, open IB Gateway, request credentials or connect to Interactive Brokers.

- **IBKR Paper** starts the order-refusing Paper reconciler. HALT and Resume change the Paper risk state. Flatten records the Paper mode but does not send a close.
- **IBKR Live** starts with orders held. **Arm recorded Live** requires typing `ARM RECORDED LIVE`; it enables simulated writes only. **First-ten approvals** lists each request and its terms. Approve or decline individually; answers use the engine's single-use approval tokens. HALT blocks that engine’s new writes, including Flatten. The watchdog’s HALT file at the top of the scratch folder stops both engines. Resume requires `RESUME` and does not override a HALT file.
- **Orders**, **Fills** and **Not settled** open the selected engine's journal. Orders and Fills show the latest 40 entries; Not settled shows unresolved orders and why the journal holds them. Opening a journal neither retries nor resolves an order.

### Review an IBKR Live session plan

To select approved plans instead of signed strategies, add `"sessionPlans": { "symbols": ["F"] }` to `live.json` and include its `at` replay timestamp. Set `at` inside the planning window and before the exchange opens. Select **Arm recorded Live** to draft a new plan; **Start held** pauses drafting but still lets you review and approve a saved draft before the bell.

For Codex drafting, use the planner's `providers` mode and set `analyst`, `researcher`, and `manager` to `codex-cli` in `llm.json`. Other routes cannot draft a live plan. The request includes only the market and public symbols. To replay without launching Codex, include `sessionPlans.draft` with `market` (`uk` or `us`) and `output` (a recorded response with `marketView`, `noTradeReasons` and `stocks`).

Review the stocks, ratings and entry conditions in **IBKR Live · Session plans**, then approve the displayed draft before the deadline. Approval does not arm the engine or approve an order. After the exchange opens, each buy still has to pass the chart, risk and first-ten order checks. If the draft changes or expires, the replay does not fall back to a signed strategy.

This window does not demonstrate a real Gateway session, paper order or live order. The CLI's separate [Paper](ibkr-paper-engine.md) and [Live](ibkr-live-engine.md) launchers still work as before.
