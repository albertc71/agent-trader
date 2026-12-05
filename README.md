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

1. Kill switch. The dashboard's switch (`setKillSwitch`) or a file named `HALT` in the data folder stops every new order, closes included. A halt file or switch state that cannot be read counts as on. The two are separate: turning the switch off leaves a halt file in force until it is deleted. The switch is read again immediately before an approved order is written to eToro, so an order still waiting for its key or the request budget when the switch engages is not sent, and the journal records it as not sent.
2. Market open. The exchange is open and eToro says the stock is currently tradable. Every market input names the eToro instrument it was read for (the stock inputs, the quote and the eligibility), and inputs for another stock block the buy.
3. Fresh inputs. The quote is under 60 seconds old, and the plan was written for today's London date and the stock's session (`.L` stocks are UK, the rest US).
4. Plan permits. Buys only, so nothing opens a short, and the plan rates the stock Buy or Overweight.
5. Two signals. The code's chart condition is true and Jev's `entry_match` is at least 0.8, so news alone never buys. A news item on the stock from the last 30 minutes scoring 0.7 or more as contradicting or promotional blocks the buy.
6. Size caps. One position per stock, counting each open order the account snapshot may not show yet as held: those the journal holds unsettled, and those it saw fill whose position the snapshot does not list. A fill stays counted until a snapshot lists its position or eToro's lookup of the order says the position closed, never on a clock reading alone; a fill whose lookup never answers stays counted, which blocks buys rather than overspend. Each counts at the cost saved under its own journal intent before it was sent. At most 8 positions, each position and each such open order counted, even when two share a stock: a position in the same stock does not show that an open order filled; a buy is cut to 5% of equity, then to what is left under 50% of equity invested. An open order with no saved cost blocks every buy.
7. Loss rules. Equity 2% under the London day's first reading pauses buys until the next day. 5% under the peak halves the size. 10% under the peak halts buys and lists every position to close, until `npm run risk -- restart` sets a new peak. The pause and the halt are read again with the kill switch immediately before a buy is written, so a buy still waiting when either is recorded is not sent; loss state that cannot be read then stops the buy too. Closes are never stopped by the loss rules.
8. Order shape. At most 20 orders approved a day, buys and closes together, while a close made during the 10% drawdown halt is never stopped by the limit and does not count toward it. The day's count is read and the approval written in one write transaction, so two processes sharing the store cannot both take the last slot. An approved order shown never to have been sent (the journal refused it as busy, or a last check or its saved cost stopped it before the write) gives its slot back; an order whose outcome is unknown keeps it. Then the limit within 10% of the ask, eToro's band; leverage 1, so the size is cut to the cash not already promised to unsettled orders. The account lists `heldOrders`, the order number and amount of each hold eToro already took out of cash; an unsettled order's cost is taken from cash less only the holds under its own order number, so a smaller hold covers only what it holds, and an order whose answer was lost, having no number, is taken in full; units rounded down so the order costs no more than the size left, within eToro's unit maximum, and blocked when it rounds under eToro's minimum; a stop 2% under and a target 4% over the limit.

Sizes, cash and eToro's minimums are US dollars, while prices stay in the quote's own unit. Each check carries `usdPerQuoteUnit`, the dollars one unit of the quote is worth: 1 for a US stock, and the pound's dollar rate divided by 100 for a London (`.L`) stock quoted in pence. A missing rate blocks the buy, and so does a London rate of 0.1 or more, which would be a pound rate given for a pence quote, or a US rate other than exactly 1. The order's limit, stop and target stay in pence.

A close passes only the kill switch, the market gate (`checkClose`), with market inputs for the position's own instrument, and the daily order count, since it adds no exposure. During a 10% drawdown halt a close is journaled as a forced close; only the saved halt itself decides that, so a halt that cannot be read gives no exemption, and other loss state that cannot be read does not hide a readable halt. `placeBuy` and `placeClose` send through the order journal, which still sends each order at most once. A restart after a halt leaves a same-day 2% pause in force until the next day. Saved switch or loss state that is present but not in the shape the engine wrote blocks every buy: a day that is not a real calendar date, or a day saved without the equity it started at, counts as unreadable. Each check's account carries `at`, the time the portfolio was read, and `heldOrders`. `createRiskEngine` takes an optional `statHalt`, the call that reads the halt file, so a test can make the path unreadable while an order waits.

The AI spend cap reserves the most a planning call may cost before it runs. A reservation is granted only while the London day's charged spend, every open reservation and this one stay within US$3, and the check and the reservation are made in one write transaction, so processes sharing the ledger cannot together pass it. The call's charge then replaces its reservation; a reservation never settled keeps counting in full. The ledger alone does not bound what a provider charges: each paid caller must set a hard limit on the call itself (such as a maximum token count) whose worst-case cost is no more than its reservation. A charge larger than its reservation is still recorded in full, reported as over the reservation (`spend settle` prints it), and once the day is past US$3 no further call is reserved.

Every limit sits in `config/risk.json`, which the dashboard shows. A file that is missing, has an unknown or missing setting, or a value out of range is refused, so the engine never runs without limits.

```
npm run risk -- show                     # limits, kill switch, loss state, AI spend, latest clamp rows
npm run risk -- switch on                # or off
npm run risk -- try proposal.json        # preview a proposal; sends nothing and saves nothing
npm run risk -- try-close close.json     # preview a close: { position, market }; sends nothing and saves nothing
npm run risk -- equity account.json      # record equity for the loss rules
npm run risk -- restart <equity cents>   # resume after a 10% halt
npm run risk -- spend reserve 0.05 analyst  # then: spend settle <reservation> 0.03
npm run risk -- spend record 0.05 "portfolio manager"  # a charge with no reservation
```

`try` and `try-close` print the verdict and the rows a live check would write, then discard them, so a preview counts toward no daily order limit and moves no loss state.

Options: `--data <folder>` (default `data`), `--config <file>`, `--now <ISO time>`. The formal checks in `src/risk/formal.test.ts` cover four rules on the real engine: a clamp never grows an order, the kill switch blocks every order, the kill switch also stops an order it engages on between approval and the write (while the broker reads its key, and while the request waits for the trading budget, through each of the four ways the switch is on), an order of unknown outcome is never resent (replays of the order journal's spec check, through the engine and the journal), and no order passes the size caps, for US and London stocks.
