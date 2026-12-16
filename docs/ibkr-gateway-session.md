# IB Gateway session

How agent-trader holds its connection to IB Gateway, what it does when the session lapses, and what stays your job.
The connection, backoff, restart, silent-port, wrong-account and link-loss behaviour below is checked over a real loopback socket against a stand-in server that replays the documented TWS frames to the real `@stoqey/ib` client. The reconfirmation step is checked over that socket once (a stalled read during reconfirmation), and otherwise against the engine over a scripted stand-in gateway with an injected clock. None of it has run against a real Gateway yet, so how a real Gateway times its restarts and prompts is still unverified.

## The connection

- The socket opens only on this computer (`127.0.0.1`, `localhost` or `::1`).
- A paper engine uses the paper ports, 4002 (IB Gateway) and 7497 (Trader Workstation). The live ports, 4001 and 7496, are open only to a live engine that was started armed. The [live engine](ibkr-live-engine.md) runs only over the stand-in so far, so the factory refuses live mode for now.
- Each attempt that fails is retried after 1 s, then 2 s, 4 s and so on up to 60 s.
- Gateway restarts itself every day at the time you set in its configuration. The session notices the drop, keeps retrying, and carries on by itself when Gateway is back and names the account again.
- Once the account is named, nothing is bought until the session has been **reconfirmed**: the engine reads this connection's executions and looks up every order whose outcome is unknown by the order number it was sent under, which is saved with the order before it is dispatched. An order that only IBKR's completed list shows settles only when the journal had already bound its permanent id; without that binding it stays held and is never sent again. An unknown order is looked up, never sent again, and a lookup that cannot be read keeps buys refused. A reconfirmation that fails drops the connection and starts again on a new one with backoff.
- When Gateway reports that its link to IBKR's servers dropped (codes 1100 and 2110), the account named earlier no longer counts. When the link returns (1101 or 1102), the engine asks Gateway to name the account again, waits for the answer within the same time limit as a new connection, and reconfirms before buys resume. An account list that arrives while the link is down confirms nothing. A read that times out, in any tick, drops the connection and starts a new one with backoff. The account stops counting as soon as the engine gives a connection up, and an account list counts only during a live connection attempt. Closing the engine stops the reconnecting, and waits for a reconfirmation already running before it closes its files.
- A session with no engine bound to it never reaches ready.

## When Gateway needs you

Interactive Brokers asks for a two-factor sign-in on your phone about once a week (the weekly re-authentication, usually seen on a Monday). The program never signs in for you: it stores no password, runs no IBC or other login automation, and sends nothing to Gateway's login screen.

The session treats an outage as needing you when Gateway's API port stays closed or silent for 15 minutes (a daily restart is well inside that), when the engine starts and nothing is listening, or when Gateway is signed in under a different account. The engine status then carries the words `Sign in to IB Gateway` in its `notice` field. The [IBKR desktop replay](ibkr-desktop.md) draws the notice on the affected engine card when a recording reproduces it. The replay does not connect to a real Gateway. The session keeps knocking on the port. The notice stays until buys have resumed, so it is still shown while the account is being reconfirmed after you sign in.

The label is `weekly-reauthentication` when the outage began on the weekly day (Monday), `not-signed-in` at start, `wrong-account` for another account, and `session-lost` otherwise.

### While the session is down or unconfirmed

- Every new buy is refused, whatever the plan or strategy says.
- Stops and targets already resting at IBKR stay in force; the program does not cancel or resend them.
- Closes are never held by this gate. A close is still sent only over a confirmed connection and is never assumed to have gone through until IBKR confirms it.
- Buys resume only after the account is reconfirmed.

### A lot left without its stop or target

A close cancels the lot's target, then its stop, and only then sends the sale, so a stop and a sale never both sell the same shares. If the connection drops, the kill switch is turned on or IBKR refuses a request partway through, the close can end after a cancel with no sale sent. The program checks the connection and the close's own conditions (kill switch, halt, trading hours, flatten and approval) right before each cancel, as it does before the sale, so a close that would be refused cancels nothing, and one stopped between the two cancels keeps its stop. Nothing re-places a cancelled stop or target by itself: a stop and target with no buy attached is an order shape this program has not shown IBKR accepts.

Instead, the lot is recorded as unprotected:

- A close that may have sent a cancel and then ends without handing its sale to IBKR records the lot at once, before the connection is back, naming each order it cancelled. A close whose stop or target sold what was left while it ran records nothing, and drops any record the lot had.
- Every confirmed reading records any lot with shares left whose stop or target IBKR does not show working, unless a sale of it works or has filled, and drops the record once the lot has both orders working, is being sold or is sold. A reading leaves alone a lot that a close is working on, or that a close began or finished on since the reading read IBKR's orders.
- Only one close of a lot runs at a time: a second close while the first is under way is refused.
- The record names what is missing: the stop, the target or both. It keeps the time the lot was first recorded, and its reason changes only when a further order is found missing, so a target lost first and the stop later make the record name both.
- The record survives a restart. The engine status lists each such lot in its `unprotected` field (position, contract, what is missing, since when and why), read from the lot record so it shows while the connection is down, and the log gets one line per lot. The trading loop adds one error for each lot to its activity, which the desktop's status line shows as the last loop error. A lot whose record later names a further missing order is logged and added again.

A later close that sends the lot's sale clears the record once a reading shows the sale working; a stop set by hand at IBKR is not the program's own order and does not clear it. If IBKR then cancels or rejects that sale with no shares sold, the order journal's next lookup of it frees the lot, so another close can sell it. If IBKR cancels it after selling part of the lot, the order journal holds the position until a person resolves that part-filled close. On a paper engine the lookup frees the lot too, and the next close after the resolve sells the shares left, unless IBKR's position shows the account holding fewer shares than the program's lots in that stock, or lists that position more than once. A live engine keeps the lot reserved, so the shares left stay with a person and the engine never sells them. A sale still working, or one that sold the whole lot, keeps a second close of the lot refused. The status and the loop's activity carry the unprotected-lot alert; the desktop replay does not list those alerts.

## Use a second IBKR username for the bot

One IBKR username holds one session: logging in on your phone or the web with the same username while Gateway is signed in ends Gateway's session, and the program then reads that as a lapse. Create a second username for the bot under your account's user settings, give it only the permissions the bot needs, and sign Gateway in with that username. Keep your own username for the app and the web.

## Orders per fill

IBKR expects an account's order messages (placed, changed and cancelled) to run at about 20 per fill or fewer. The program counts each order message when it is dispatched, before any reply, and gives it back only when it is proved never to have left. A fill counts once the engine's lot ledger has accepted it as this client's own execution, by the time it happened. Both are counted over a rolling day, and new buys pause when the ratio passes 10, so a run of unfilled orders stops well before IBKR's own limit. The window is kept in the engine's data folder per account and client, so a restart does not lift a pause. A window file that cannot be read holds buys for a day, whatever fills arrive. While the file cannot be written, no new buy is sent; sales, stop changes and cancels still go. The hold is then also kept in the engine's database, so a restart before the file is written again holds buys for a day. If the database refuses that write too, the hold lasts only while the program runs, and a restart reads the older window. With no fills yet, the ratio is the order count. Exits are never paused. The status shows `orderFlow` with the counts and whether buys are paused.

## Checking it

`node --test src/broker/adapters/ibkr/connection.test.ts` runs the real SDK against `tws-stand-in-server.ts` over a loopback socket: connect, daily restart, a silent port, a wrong account, and Gateway's codes 1100 and 1102. `session-formal.test.ts` explores every sequence of up to five of ten session events (111,111 sequences) and checks, against a reference model written from the events alone, that no buy is written unless the connection that stands has been named, has lost neither socket nor link since, and has been reconfirmed. The bound is five events deep; longer sequences are not explored.
