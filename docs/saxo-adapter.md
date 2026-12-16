# Saxo UK OpenAPI adapter

The Saxo UK adapter (`src/broker/adapters/saxo/`) implements `BrokerAdapter<number>` (`venue: 'saxo'`, keys `'saxo:<Uic>'`) beside the eToro and IBKR adapters. It is currently wired and verified against a local HTTP stand-in (`src/broker/adapters/saxo/stand-in.ts`), with real-network order writes to `gateway.saxobank.com` disabled behind `SAXO_REAL_WRITES_ENABLED = false` until SIM confirms immediate-or-cancel brackets end-to-end.

## Modules

- `src/broker/adapters/saxo/venue.ts`: defines the `'saxo'` venue identifier, `'saxo:<Uic>'` integer key helpers (`saxoKey`, `saxoUic`), `SAXO_SIM_DEFAULTS` (`dataDir: 'data-saxo-sim'`, `port: 3004`, `owner: 'saxo-sim'`), service groups (`trade`, `port`, `ref`, `chart`, `dm`, `cs`), capabilities (`limit-ioc`, `attachedStops: true`, `supportsFractional: false`, `historyBarCap: 1200`), and UK Classic / ISA fee assumptions (`SAXO_COSTS`).
- `src/broker/adapters/saxo/routes.ts`: pins SIM to `https://gateway.saxobank.com/sim/openapi/` and LIVE to `https://gateway.saxobank.com/openapi/` (allowing loopback `127.0.0.1` / `localhost` only when `standInOrigin` is explicitly supplied). Every request must satisfy `matchRoute`, which rejects non-`Stock` assets, `Count > 1200` on `/chart/v3/charts`, path traversal, unexpected query parameters, and any write to `/dm/v2/disclaimers`. `SAFE_KEY` and `/port/v1/accounts/...` accept the `|` separator present in Saxo account keys.
- `src/broker/adapters/saxo/transport.ts`: enforces the `SAXO_REAL_WRITES_ENABLED = false` lock keyed strictly on `standInOrigin === undefined` (so custom `request` overrides cannot bypass the real-network lock), refuses LIVE order writes unless `liveOrdersArmed` is `true`, enforces a shared 1 order/second rolling window on `POST/PATCH/DELETE /trade/v2/orders`, enforces independent 120 requests/minute rolling windows per service group, honours `X-RateLimit-Session-*`, `X-RateLimit-SessionOrders-*`, `X-RateLimit-AppDay-*` and `429 Retry-After` waits, retries only `GET` once on `429` (never order writes), and maps `408`/`409`/`5xx`/timeouts to `BrokerStatusError` / `BrokerUnconfirmedError` (`unknown`).
- `src/broker/adapters/saxo/broker.ts`: implements `BrokerAdapter<number>` with:
  - Fail-closed account selection in `ensureAccount` (requires explicit `accountKey`, a single `IsDefault: true` account, or a single active account).
  - Pre-buy `POST /trade/v2/orders/precheck` (`FieldGroups: ['Costs']`) and cost extraction in `quoteCosts`.
  - `PreTradeDisclaimers` handling: extracts `{ DisclaimerContext, DisclaimerTokens[] }` from precheck bodies or `400` responses, fetches `GET /dm/v2/disclaimers?DisclaimerTokens=...`, never auto-accepts, and blocks subsequent unattended buys on that `Uic`.
  - Downward/upward tick rounding via `Decimals`, `TickSize` and `TickSizeScheme`, whole-share `Amount`, `ManualOrder: false` on every order request (`open`, related `Stop`/`Limit` legs, `close`, `editStops`), `ImmediateOrCancel` entry with at most one `GoodTillCancel` `Stop` and one `GoodTillCancel` `Limit`, and `ExternalReference` + `x-request-id`.
  - `DelayedByMinutes > 0` rejection for LIVE quotes and buys (permitted on SIM).
  - Pre-write failure normalisation (`NotSentError`) for reads before any order write, plus `lookupOpenByRequestId` (`reconcileByExternalReference`) wired into `src/orders/journal.ts` to settle unknown opens without an `OrderId` via `/port/v1/orders/me` and `/cs/v1/audit/orderactivities`.
  - Guarded `close()`: checks `beforeWrite` on `DELETE /trade/v2/orders/{OrderIds}` as well as the closing `Sell`, cancels only working orders tied to the position or its opening order, confirms terminal audit status and re-reads remaining position units before selling, and raises `BrokerUnconfirmedError` if cancellation succeeded but the closing `Sell` could not complete.
  - Full documented PATCH bodies (`AccountKey`, `OrderId`, `AssetType`, `Uic`, `Amount`, `BuySell`, `OrderType`, `OrderPrice`, `OrderDuration`, `ManualOrder: false`) with distinct `x-request-id` headers per leg in `editStops`.
- `src/broker/adapters/saxo/stand-in.ts`: loopback HTTP server simulating the Saxo OpenAPI surface for unit, e2e and formal property/bounded checks.

## `saxo-sim` store isolation and ops

All SQLite stores (`market.sqlite`, `orders.sqlite`, `risk.sqlite`, `loop.sqlite`, `jev.sqlite`, `planner.sqlite`) support owner `'saxo-sim'` in `src/environment.ts`. Legacy Demo/Real commands (`assertLegacyStore`) refuse `'saxo-sim'` stores with `ForeignStoreOwnerError`. `src/ops/readings.ts` checks `market-data` failures across the active venue's `fetch_log` source (for example `'saxo'`), and `readOps(..., { owner: 'saxo-sim' })` verifies the `'saxo-sim'` owner stamp on each SQLite file.

## Model data fence

`src/broker/model-fence.ts` (`assertNoSaxoDataForModel` / `SaxoModelFenceError`) blocks any Saxo market, account, position, order or code-only snapshot data from reaching any AI model path (`src/planner/agents.ts`, `src/planner/claude-api.ts`, `src/planner/claude-cli.ts`, `src/planner/subscription-clis.ts`, `src/jev/client.ts`, `src/llm/caller.ts`). Market stores stamped `'saxo-sim'` mark `buildSnapshot` outputs as code-only in `src/market/snapshot.ts`, and `src/loop/service.ts` skips planner/screener model sends whenever the market store is code-only or the broker venue is `'saxo'`.
