# agent-trader

A multi-agent trader for eToro. This first part is its eToro Demo broker adapter: the routes it may call, the transport, the broker that reads eToro's answers, a SQLite order journal and the key store. Later parts add risk gates, market data, the screening and planning agents and the trading loop.

Requirements: Windows, Node 22.18 or newer. TypeScript runs through Node's type stripping, so there is no build step.

```
npm install
npm test          # unit tests and the formal checks
npm run check     # TypeScript type check
```

## Keys

The adapter reads eToro keys from Windows Credential Manager under the service `agent-trader`. Each eToro key has a public key, sent as `x-api-key`, and a private key, sent as `x-user-key`. The Demo Read pair is stored as `etoro-demo-read-api-key` and `etoro-demo-read-user-key`; the Demo Write pair as `etoro-demo-write-api-key` and `etoro-demo-write-user-key`. Every read uses the Read pair and every order uses the Write pair. A Write private key equal to the Read private key is refused.

`npm run keys:store` writes the four entries from the environment variables `ETORO_APPLICATION_KEY`, `ETORO_DEMO_READ_KEY`, `ETORO_DEMO_WRITE_PUBLIC_KEY` and `ETORO_DEMO_WRITE_PRIVATE_KEY`, and prints entry names only. It writes nothing when any value is missing.

`npm run probe:demo` is a read-only check on the Demo account: the portfolio, eligibility for the watchlist, and market data for AAPL and VOD.L. It sends no order. Set `PROBE_OUT` to a folder to keep the parsed answers as JSON.

## Broker adapter

- `src/broker/routes.ts` lists every route the app may call. The transport refuses anything else before it reaches the network: Demo portfolio, eligibility, open, open lookup by order number, cancel, close, close lookup, stop and target edit, and market data search, instruments, rates and candles.
- `src/broker/transport.ts` sends the key pair and a UUID `x-request-id`, gives up after 10 seconds and refuses answers over 1 MB. Order writes and eligibility share a budget of 20 a minute; portfolio, lookups, stop edits and market data share 60 a minute, eToro's guide figure, until a measurement shows its reference pages' 120 holds. After a 429 the budget waits for `Retry-After`; a read is repeated once, an order never.
- `src/broker/etoro.ts` reads eToro's answers. It accepts eToro's documented and live spellings (`USD` or `usd`, `positionId` or `positionID`, `REAL` or `real`). Order status ids: pending 1, 2, 6 and 11; filled 3; partial 5; rejected 4; cancelled 7 and 8; terminal 9 and 10. A position whose execution says closed counts as closed whatever its remaining units say. Buys are immediate-or-cancel limit orders at leverage 1, settled as real shares, in USD, with a stop loss and a take profit.
- `src/orders/journal.ts` saves each order intent to SQLite before sending it, sends the saved copy, and sends it at most once: an intent left saved by a stopped run becomes unknown and is never sent again. An answer with an order number is settled by looking up that number; reconciliation runs every minute. A 4xx answer other than 408 and 409 is a refusal and frees the stock; any other error answer, or none, leaves the intent unknown. An open or close whose answer was lost before an order number arrived, and a close eToro ended part-filled, stay unresolved, and no new order for the same stock or position is sent while they do. The journal has no way to settle them, so checking them in eToro does not unlock the stock; they stay locked locally.
