# IBKR paper engine: offline build and what a paper connection must still show

Built from IBKR's published TWS API documentation with `@stoqey/ib` 1.6.15 (pinned, MIT) behind a narrow gateway interface. Nothing here has contacted IB Gateway. The offline checks use a stand-in whose answers follow the documented callback order; they show the engine's own rules, not how IBKR behaves.

## Dependency review (`@stoqey/ib` 1.6.15 and its five dependencies)

`colors` 1.4.0, `dotenv` 17.4.2, `eventemitter3` 5.0.4, `command-buffer` 0.1.0 and `function-rate-limit` 1.1.0 are locked with integrity hashes. None runs an install script. The package opens a network socket only in its `net` socket class when `connect()` runs; importing it and constructing `IBApi` opens none (tested). Its configuration module lazily reads `.env` and environment variables, so the engine passes host, port and client id itself and refuses any endpoint that is not loopback on a paper port (4002 for IB Gateway, 7497 for TWS).

## What the engine enforces offline

- A paper account id starts with `DU`; every connection and reconnect must answer exactly the one expected account before any call, and a disconnect revokes the proof.
- A buy is one whole-share IOC limit parent with a stop and a target child, only the last order transmitting, on prices rounded to the contract's tick rule (limit down, stop and target up).
- A sale takes only a lot the journal bound to an order this engine sent, cancels that lot's protection first, and cannot repeat.
- Lots come from executions the engine already trusted; a new or changed execution blocks until reconciled.
- Costs come from IBKR's what-if commission, plus 0.03% conversion and 0.5% stamp duty on London buys; an absent commission is an error, never a guess.
- Caps are Demo's percentages in `config/risk.json`, applied to the paper account's simulated cash.
- Buys are refused while protection is unverified and while ask source time is unverified. The quote gate has no override.

## What only a live paper connection can confirm

1. That IBKR accepts an IOC parent with linked stop and target children as one bracket, and what happens to the children when the IOC parent fills partly or not at all. Until shown, buys stay refused. If IBKR rejects it, the engine stops rather than change order semantics.
2. That the paper account id begins with `DU` for this account, and that Gateway repeats its managed-accounts answer on each reconnect.
3. Whether an ask has a trustworthy source time in any supported market-data mode. Until it does, every ask counts as stale.
4. How far back `reqExecutions` reaches, and whether a commission report always arrives for each execution. The engine keeps trusted executions locally so a long-held lot does not depend on the window.
5. The rounding choices for stop and target, the order-size cap (10,000 shares, this engine's own) and the request budgets, which are conservative local choices, not IBKR figures.
6. Tiered commission figures, which come only from what-if answers.
7. London pricing (pence against pounds) and fills in non-dollar currencies, which the offline fill mapping leaves absent.
8. Keeping a recorded-store owner of `ibkr-recorded` for these stores until the live paper step adds its own owner.
