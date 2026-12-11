# IBKR paper engine: offline build and what a paper connection must still show

Built from IBKR's published TWS API documentation with `@stoqey/ib` 1.6.15 (pinned, MIT) behind a narrow gateway interface. Nothing here has contacted IB Gateway. The offline checks use a stand-in whose answers follow the documented callback order; they show the engine's own rules, not how IBKR behaves.

## Dependency review (`@stoqey/ib` 1.6.15 and its dependencies)

Five direct dependencies, `colors` 1.4.0, `dotenv` 17.4.2, `eventemitter3` 5.0.4, `command-buffer` 0.1.0 and `function-rate-limit` 1.1.0, are locked with integrity hashes. The lock file also holds a peer chain the package declares, `rxjs` 7.8.2 and `tslib` 2.9.1, which are reviewed with it. None of the seven runs an install script. The package opens a network socket only in its `net` socket class when `connect()` runs. Constructing `IBApi` opens none, but its configuration module reads a `.env` file from the working folder, so the check builds it in a child process started in an empty folder with a bare environment and counts socket connects (zero). The engine builds the object only through `createPaperGatewayClient`, which refuses any host that is not loopback and any port that is not a paper port (4002 for IB Gateway, 7497 for TWS) before the SDK exists. The connect call is not written anywhere.

## What the offline engine enforces

Checked against a stand-in Gateway and recorded answer shapes only:

- A paper account id starts with `DU`. Every request holds the connection it began on and ends if Gateway reconnects or disconnects between its steps; every Gateway request is refused unless Gateway has named exactly one paper account, and rows of other accounts are dropped.
- A buy is one whole-share IOC limit parent (at most 10,000 shares) with a stop and a target child, only the last order transmitting, on prices rounded with the tick rule Gateway pairs with the SMART route. The engine records its intent for all three orders before sending any.
- Account equity, cash, eligibility and instrument are read by the engine and bound to the proposal's stock, never passed in by the caller. Only dollar accounts and stocks are accepted.
- A sale reserves its lot durably, cancels the lot's protective orders, waits until Gateway reports them ended, trusts what Gateway then reports, and sells only what is left. A second sale of the lot is refused, across restarts.
- An order counts as this engine's own only when a durable intent names it and client, instrument, account and side agree with Gateway's report.
- Lots come from executions the engine already trusted. Gateway's whole answer is checked first for permanent-id conflicts and corrections; a new or changed execution of an own order blocks until reconciled.
- Costs come from IBKR's what-if commission, plus 0.03% conversion and 0.5% stamp duty on London buys; an absent commission is an error. What-if orders take ids from the same sequence as real ones.
- Caps are Demo's percentages in `config/risk.json`, applied to the paper account's simulated cash and net liquidation value.
- No order is sent in this build. Protection is unverified, so the broker refuses every buy, sale and cancel; ask source time is unverified, so the quote gate refuses every buy. A real connection stays read-only and can never be given verified protection; only a stand-in gateway can.

## What only a live paper connection can confirm

1. That IBKR accepts an IOC parent with linked stop and target children as one bracket, and what happens to the children when the IOC parent fills partly or not at all. Until shown, buys stay refused. If IBKR rejects it, the engine stops rather than change order semantics.
2. That the paper account id begins with `DU` for this account, and that Gateway repeats its managed-accounts answer on each reconnect.
3. Whether an ask has a trustworthy source time in any supported market-data mode. Until it does, every ask counts as stale.
4. How far back `reqExecutions` reaches, and whether a commission report always arrives for each execution. The engine keeps trusted executions locally so a long-held lot does not depend on the window.
5. The rounding choices for stop and target, the order-size cap (10,000 shares, this engine's own) and the request budgets, which are conservative local choices, not IBKR figures.
6. Tiered commission figures, which come only from what-if answers.
7. London pricing (pence against pounds) and fills in non-dollar contracts, which the offline fill mapping leaves absent.
8. Keeping a recorded-store owner of `ibkr-recorded` for these stores until the live paper step adds its own owner.
9. The time zone of execution times. Only ISO and `UTC`/`GMT` times are read; any other zone leaves the fill absent.
10. Whether `reqCompletedOrders` lists every terminal order of this client, and how long it keeps them.
