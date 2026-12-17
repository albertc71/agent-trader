# IBKR live engine

A live engine for Interactive Brokers beside the paper one, held to the Real limits and built and checked against the stand-in Gateway only. No live connection is wired: it refuses any other gateway, and nothing here has contacted an IBKR account. How a real Gateway answers is unverified.

```bash
npm run ibkr:live -- --stand-in                    # runs, orders held
npm run ibkr:live -- --stand-in --arm-real-orders  # runs armed, against the stand-in
```

Options: `--script <json>` sets the stand-in's answers (without it, a made-up account holds 1,000 in its base currency), `--account` (default `U0000001`), `--client-id` (4), `--data` (`data-ibkr-real`), `--port` (3003), `--risk-config` (`config/risk-ibkr-real.json`), `--registry <file>`, `--ladder <file>` and `--strategy-public-key <file>` (supply together for signed buys), `--isa` and `--once` (one tick, print the status, exit).

## What keeps it apart

- Its own data folder (`data-ibkr-real`), dashboard port (3003), engine lock on the folder and a computer-wide lock, so one live IBKR engine runs per computer.
- Its stores are stamped `ibkr-real-recorded`, so the paper, Demo and eToro Real engines refuse them, and it refuses theirs.
- It takes only a live account id (`U` and digits); a paper id (`DU…`) is refused.
- A folder stays with the account, the mode (ISA or not) and the API client id it was first started for, so an approval given for one cannot be spent by another and every order can still be found.

## Held until armed

Without `--arm-real-orders` nothing is placed, changed or cancelled: the Real guard refuses, and the gateway the engine writes through refuses every place and cancel as well. Reads go on. The [IBKR desktop replay](ibkr-desktop.md) also starts Live held by default, with its own explicit simulated arming control and first-ten approvals.

## Limits

The caps are the `real` block of `config/risk-ibkr-real.json`, the engine's own copy of the eToro Real limits, so an edit to eToro's file does not change IBKR's. The loader refuses anything looser than: US$50 an order, US$250 open, a buy pause after US$25 lost in a day, the first 10 orders (buys and closes) approved on the dashboard within 10 minutes, and the kill switch after 5 rejections in a row. The gates of the same file allow 3 positions. An order counts toward the 10 only once IBKR has answered it; one only saved, sent without an answer or refused before sending does not.

## What it buys and sells

- **Only dollar stocks.** A fill in another currency is not valued, so its loss could not be measured. A London stock is shown as not tradable.
- **Never on borrowed money.** A buy is written only when its value plus the spread, IBKR's what-if commission and, in an ISA, the 0.03% conversion are within the cash held. Every buy still working in the account, its own or one placed by hand, is taken out of that cash first with its charges; one that cannot be priced, such as a market order, holds buys until it ends, as does one of the engine's own when any report of it gives another price or size. A buy is refused at dispatch if, since it was checked, the cash or the working buys have changed, an order shows a new fill, an execution is new, changed or contradicts another report of itself, or the shares held of its stock or of any stock in the book have changed. While an order of the engine, a stop, target and sale included, reports a fill its executions do not match, it buys nothing and still sells.
- **Costs within limits.** Spread is held to 0.5% and total cost to 1%, judged by the guard and again on the costs read just before the write. A missing or unreadable commission or quote refuses the buy, as does a commission in a currency other than dollars.
- **Fresh quotes only.** Every quote a buy rests on (the stock's, the pound rate, each held stock's and each working buy's) must name a source time within the last 60 seconds, still so at the moment of the write. Without one for a held stock the book is not valued. A held stock's quote must also be for that contract and not crossed. Just before the write, the US$250 open cap, the day-loss pause and the drawdown limits are checked again at those quotes.
- **Exits do not wait for cash.** When cash or the pound rate cannot be read, buys are refused and holdings are still valued and closed.
- **Only its own lots.** It values and closes what it bought. Other holdings in the account are left out of its caps and are never sold. When IBKR reports fewer shares of a stock than the engine's lots, or reports the stock twice, it buys nothing, does not value the lot and sells nothing. It never buys a stock the account is short or reports twice. The holding is checked before the stop and target are cancelled, again before the sale and as the sale is dispatched.
- **Signed strategy mode.** The stand-in CLI buys only if the signed lab trial has reached the pilot stage and its fixed entry rule holds on completed daily bars. It uses the trial’s ATR stop and target, signal or time exit, and cooldown; the Real gates can still refuse the order. Neither a saved session plan nor a Jev score authorizes a buy in this mode. Flatten and drawdown closes do not require a strategy.
- **Reviewed session plans.** When the desktop engine selects this mode, only Codex CLI may draft from public watchlist symbols. Review the stocks, ratings and chart conditions in Plans and approve the exact draft before its exchange opens. A replacement needs its own approval. Code checks the current chart, order limits and first-order approvals separately; it never falls back to a signed strategy.
- **Trying signed strategies offline.** Pass `--registry <approved.json> --ladder <ladder.json> --strategy-public-key <public.pem>` together. Use a disposable operator key and test files: the supplied public key is the stand-in run’s trust root. Without these flags the stand-in buys nothing. This does not configure a connection to a real account.

### ISA

`--isa` reads cash in pounds, takes the smaller of total and settled cash, and turns it into dollars at the `GBPUSD` bid. No margin is used. The account must report pounds.

## Cost cap and commission plan

A reviewed plan’s `positionSharePct` is a percentage of the engine’s own book, not a percentage of the per-stock cap. The engine rejects a draft above `perStockPct` (25% by default). At full conviction on a US$250 book, 25% gives US$62.50 before the US$50 order cap. At US$12 a share that allows four whole shares (US$48). A 5% draft still allows only US$12.50 before rounding, or one such share.

Under a US$50 order cap, a minimum commission decides what can be bought. A US$1.00 minimum (IBKR's fixed US pricing) is at least 2% of the order, so every buy is refused. A US$0.35 minimum (tiered pricing) is the whole 1% limit on a US$35 order, which leaves no room for a spread or a conversion charge: with a US$0.04 spread the smallest order that passes is US$39, before any conversion. An order of exactly US$50 is within the cap. Shares are whole, so only a stock priced at US$50 or less can be bought.

## Before a live connection

A connection, its own store owner, a check of how Gateway reports rejections (an order IBKR refuses but shows as cancelled with nothing filled would not count toward the halt), and the consent for automated use of market data listed in [the operator reference](operator-reference.md#broker-and-model-provider-terms). A real connection also has to name each quote's source time, or every buy is refused; whether Gateway's snapshot quote gives one is unverified.
