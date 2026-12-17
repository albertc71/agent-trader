# Saxo UK Live engine

`npm run saxo:live -- --stand-in` starts the isolated Saxo UK Live engine against local stand-ins (`scripts/saxo-live.ts`, `src/loop/runtime.ts` with `broker: 'saxo'`). Both `scripts/saxo-live.ts` (requires `--stand-in`) and `scripts/start-engine.ts --broker saxo` (requires `--fixtures <file>`) refuse live-network launches so no live Saxo account or OS keyring is contacted during offline verification, and `SAXO_REAL_WRITES_ENABLED` in `src/broker/adapters/saxo/transport.ts` remains `false`.

## Isolation and defaults

- **Data folder**: `data-saxo-live` (`risk.sqlite`, `market.sqlite`, `orders.sqlite`, `jev.sqlite`, `planner.sqlite`, `loop.sqlite`, `real.sqlite`).
- **Store stamps**: `saxo-live` (live/stand-in runs) and `saxo-live-recorded` (recorded fixture runs). `claimStores`, `claimOpenStore`, `assertLegacyStore`, and `readOps` isolate these stores from Demo, Real (`real`/`real-recorded`), IBKR, and Saxo Sim (`saxo-sim`).
- **Ports**: dashboard on `127.0.0.1:3005`, exclusive computer lock on `127.0.0.1:47305` (`SAXO_LIVE_LOCK_PORT`, separate from eToro Real's `47301` and IBKR Live's `47303`).
- **Real caps & schedule**: uses its own `config/risk-saxo-live.json` (US$50/order, US$250 open across own journaled positions, 3 positions, US$25 daily loss pause, 10% own-book drawdown halt, first 10 orders approved on the dashboard within 10 minutes, 5 consecutive rejections halt, checked by `loadRealRiskConfig` so looser values are refused) and its own `config/schedule-saxo-live.json`, separate from `config/risk-real.json` and `config/schedule-real.json`, and never waived by another broker's orders.
- **Arming hold**: all order writes (`POST`/`PATCH`/`DELETE` in transport and `createRealGuard`) remain held unless started armed with `--arm-real-orders`.
- **Own book**: values, caps, and closes only positions opened by this engine's own order journal (`recoverOwnBook: true`). Pre-existing or manual holdings on the account are untouched.

## Account mode and ISA cash-only rules

- Default account mode is `isa` (`--account-mode isa|general`).
- In `isa` mode, every connect, reconnect, portfolio read, and order write verifies `AccountSubType === 'UKISA'` and `Currency === 'GBP'`. In `general` mode, `GBP` or `USD` cash accounts are accepted.
- Both cash-only modes refuse margin trading flags (`UseCashPositionsAsMarginCollateral === true`, `IsMarginTradingAllowed === true`, or margin `AccountType`), enforce `AssetType: 'Stock'` only, `leverage: 1`, long-only buys, and size strictly against `CashAvailableForTrading` minus pending unsettled commitments and precheck `EstimatedCashRequired`. (Funded cash accounts report positive `CollateralAvailable` in Saxo `BalanceResponse`, so account eligibility is governed by those documented account flags and `CashAvailableForTrading`.)

## GBP/USD FX valuation and generalised cost judgement

- `broker.fxRate('GBPUSD')` uses a narrow allowlisted read-only `FxSpot` quote lookup (`GET /ref/v1/instruments?Keywords=GBPUSD&AssetTypes=FxSpot` followed by `GET /trade/v1/infoprices/list?AssetType=FxSpot&Uics=<id>`), returning `null` (and reporting delayed LIVE quotes) whenever missing, unreadable, or delayed (`DelayedByMinutes > 0`). If a held order's currency cannot be resolved, `portfolio()` flags `cashValuationMissing` rather than assuming `USD`.
- `judgeCosts` in `src/real/guard.ts` converts Saxo precheck charges (`commission` min `0.08%`, `fx` conversion fee `0.60%` when crossing currencies, UK `stampDuty` `0.50%` on LSE buys, and quoted bid-ask `spread` from precheck or infoprices) into USD and enforces `maxSpreadPct` (`0.5%`) and `maxTotalCostPct` (`1%`), failing closed when available cash cannot be read, while leaving eToro cost checks unchanged.

## `VISION.md` live-order and model rules

- Zero Saxo account, balance, position, margin, or market values can cross `src/broker/model-fence.ts` (`SaxoModelFenceError`) or `isCodeOnlyMarketStore` / `isCodeOnlySnapshot`.
- `hasClaudePlannerRoute` and `runSessionPlan(..., { refuseClaudeRoutes: true })` refuse `claude-cli`, `claude-api`, Anthropic routes, and `antigravity-cli` routes; `isCodexPlanner` and `draftLiveCodexPlan` accept only `mode: 'providers'` with all three roles (`analyst`, `researcher`, `manager`) on `codex-cli` (refusing `openai` API, `grok-cli`, `xai`, `google`, and `openai-compatible`).
- Live session drafts must be drafted by Codex CLI before the exchange opens without feed provenance, require operator approval before open via the shared review gate (`livePlanGate` / `approvedPlanBuy`), and are re-verified against exact draft hash and live chart conditions at dispatch; `createRuntime` sets `liveBuySource: 'approved-plan'` while stand-in mode disables real `codex-cli` drafting (`runLivePlanner: null` unless an explicit offline double is injected).
- Signed strategies load only from service-level `signedStrategies` files (`readLiveStrategies`, never caller-supplied `approvedStrategies`), due signed exits close independently without needing an approved draft, and Jev news fast-lane exits are suppressed on Saxo Live.
- `PreTradeDisclaimers` blocks live buys, reads `GET /dm/v2/disclaimers`, never auto-accepts, and blocks further unattended buys on that instrument.
