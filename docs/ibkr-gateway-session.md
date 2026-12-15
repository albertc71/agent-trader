# IB Gateway session

How agent-trader holds its connection to IB Gateway, what it does when the session lapses, and what stays your job.
Every behaviour below is checked offline against a stand-in server that replays the documented TWS frames to the real `@stoqey/ib` client; none of it has run against a real Gateway yet, so how a real Gateway times its restarts and prompts is still unverified.

## The connection

- The socket opens only on this computer (`127.0.0.1`, `localhost` or `::1`).
- A paper engine uses the paper ports, 4002 (IB Gateway) and 7497 (Trader Workstation). The live ports, 4001 and 7496, are open only to a live engine that was started armed. The live engine itself is a later part, so the factory refuses live mode for now.
- Each attempt that fails is retried after 1 s, then 2 s, 4 s and so on up to 60 s.
- Gateway restarts itself every day at the time you set in its configuration. The session notices the drop, keeps retrying, and carries on by itself when Gateway is back and names the account again.
- Once the account is named, nothing is bought until the session has been **reconfirmed**: the engine reads this connection's executions and looks up every order whose outcome is unknown. An unknown order is looked up, never sent again.

## When Gateway needs you

Interactive Brokers asks for a two-factor sign-in on your phone about once a week (the weekly re-authentication, usually seen on a Monday). The program never signs in for you: it stores no password, runs no IBC or other login automation, and sends nothing to Gateway's login screen.

The session treats an outage as needing you when Gateway's API port stays closed or silent for 15 minutes (a daily restart is well inside that), when the engine starts and nothing is listening, or when Gateway is signed in under a different account. The engine status then carries the words `Sign in to IB Gateway` in its `notice` field, which the desktop app shows. The session keeps knocking on the port; when you have signed in, it reconfirms the account and the notice clears.

The label is `weekly-reauthentication` when the outage began on the weekly day (Monday), `not-signed-in` at start, `wrong-account` for another account, and `session-lost` otherwise.

### While the session is down or unconfirmed

- Every new buy is refused, whatever the plan or strategy says.
- Stops and targets already resting at IBKR stay in force; the program does not cancel or resend them.
- Closes are never held by this gate. A close is still sent only over a confirmed connection and is never assumed to have gone through until IBKR confirms it.
- Buys resume only after the account is reconfirmed.

## Use a second IBKR username for the bot

One IBKR username holds one session: logging in on your phone or the web with the same username while Gateway is signed in ends Gateway's session, and the program then reads that as a lapse. Create a second username for the bot under your account's user settings, give it only the permissions the bot needs, and sign Gateway in with that username. Keep your own username for the app and the web.

## Orders per fill

IBKR expects an account's order messages (placed, changed and cancelled) to run at about 20 per fill or fewer. The program counts the orders it sent and the fills it saw over a rolling day and pauses new buys when the ratio passes 10, so a run of unfilled orders stops well before IBKR's own limit. With no fills yet, the ratio is the order count. Exits are never paused. The status shows `orderFlow` with the counts and whether buys are paused.

## Checking it

`node --test src/broker/adapters/ibkr/connection.test.ts` runs the real SDK against `tws-stand-in-server.ts` over a loopback socket: connect, daily restart, a silent port, a wrong account, and Gateway's codes 1100 and 1102. `session-formal.test.ts` explores every sequence of up to five session events and checks that no buy is written unless the session is ready.
