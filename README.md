# agent-trader

A multi-agent trader for eToro. So far it has its eToro Demo broker adapter (the routes it may call, the transport, the broker that reads eToro's answers, a SQLite order journal and the key store) and its risk engine (the gates every order passes, the kill switch and the AI spend cap). Later parts add market data, the screening and planning agents and the trading loop with its dashboard.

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

## Risk engine

Conviction requests, risk disposes: a proposed buy passes eight gates in order, and each gate may only block it or shrink its size. Size a gate removes is not spent elsewhere; it stays cash. Every clamp and every block is written to the clamp journal in `data/risk.sqlite` with the gate, the limit, the stock, the size before and the size after. Any failure inside the engine, and any input it cannot read, blocks the order.

1. Kill switch. The dashboard's switch (`setKillSwitch`) or a file named `HALT` in the data folder stops every new order, closes included. A halt file or switch state that cannot be read counts as on. The two are separate: turning the switch off leaves a halt file in force until it is deleted.
2. Market open. The exchange is open and eToro says the stock is currently tradable.
3. Fresh inputs. The quote is under 60 seconds old, and the plan was written for today's London date and the stock's session (`.L` stocks are UK, the rest US).
4. Plan permits. Buys only, so nothing opens a short, and the plan rates the stock Buy or Overweight.
5. Two signals. The code's chart condition is true and Jev's `entry_match` is at least 0.8, so news alone never buys. A news item on the stock from the last 30 minutes scoring 0.7 or more as contradicting or promotional blocks the buy.
6. Size caps. One position per stock, counting unsettled orders from the journal as held at the cost the engine approved them at; at most 8 positions, each position counted even when two share a stock; a buy is cut to 5% of equity, then to what is left under 50% of equity invested. An unsettled order with no matching approval blocks every buy.
7. Loss rules. Equity 2% under the London day's first reading pauses buys until the next day. 5% under the peak halves the size. 10% under the peak halts buys and lists every position to close, until `npm run risk -- restart` sets a new peak.
8. Order shape. At most 20 buys approved a day; the limit within 10% of the ask, eToro's band; leverage 1, so the size is cut to the cash not already promised to unsettled orders; units rounded down so the order costs no more than the size left, within eToro's unit maximum, and blocked when it rounds under eToro's minimum; a stop 2% under and a target 4% over the limit.

Sizes, cash and eToro's minimums are US dollars, while prices stay in the quote's own unit. Each check carries `usdPerQuoteUnit`, the dollars one unit of the quote is worth: 1 for a US stock, and the pound's dollar rate divided by 100 for a London (`.L`) stock quoted in pence. A missing rate blocks the buy, and so does a London rate of 0.1 or more, which would be a pound rate given for a pence quote. The order's limit, stop and target stay in pence.

A close passes only the kill switch and the market gate (`checkClose`), since it adds no exposure. `placeBuy` and `placeClose` send through the order journal, which still sends each order at most once. A restart after a halt leaves a same-day 2% pause in force until the next day.

The AI spend cap allows a planning call only while the London day's recorded spend plus the call's estimate stays within US$3.

Every limit sits in `config/risk.json`, which the dashboard shows. A file that is missing, has an unknown or missing setting, or a value out of range is refused, so the engine never runs without limits.

```
npm run risk -- show                     # limits, kill switch, loss state, AI spend, latest clamp rows
npm run risk -- switch on                # or off
npm run risk -- try proposal.json        # check a proposal; sends nothing
npm run risk -- try-close close.json     # check a close: { position, market }; sends nothing
npm run risk -- equity account.json      # record equity for the loss rules
npm run risk -- restart <equity cents>   # resume after a 10% halt
npm run risk -- spend allow 0.05         # or: spend record 0.05 "portfolio manager"
```

Options: `--data <folder>` (default `data`), `--config <file>`, `--now <ISO time>`. The formal checks in `src/risk/formal.test.ts` cover four rules on the real engine: a clamp never grows an order, the kill switch blocks every order, an order of unknown outcome is never resent, including when its answer arrives late, and no order passes the size caps, for US and London stocks.
