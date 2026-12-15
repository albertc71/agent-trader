# Vision

`agent-trader` exists so that one operator can let a trading loop act on their own broker accounts without an order leaving the computer unless code has checked it, and without the loop buying with real money on anything the operator has not signed or approved.
It serves that operator, who runs it on a Windows or Linux computer.
Live means real money on any broker, and an engine that trades live is a Real engine: eToro's Real pilot, or an Interactive Brokers UK or Saxo UK engine.
Demo means a broker's practice account: eToro Demo, Interactive Brokers paper or Saxo simulation. AI session plans, Claude's included, keep running on Demo, where no real security is bought or sold.
Unattended means the operator is not watching each order; it does not mean the operator is absent from starting the run.
It turns a signed strategy, an approved Codex session plan or, on Demo, an AI session plan, together with current quotes and news, into an order that the code approves, or into a recorded refusal.
It owns exactly one thing: the path from a proposed order to a broker, and the checks it must pass first.

## Brokers and the multi-broker rule

- Interactive Brokers UK and Saxo UK are the brokers for unattended live trading.
- eToro's Demo engine and its Real pilot are kept beside them, and the Real pilot follows every live rule in this vision.
- Webull UK is not a live broker, because its terms require each order to be checked by the user before it executes.
- Each broker runs as its own engine, with its own account, data folder, journal, caps and config file, and its own key store entry where the broker uses a key or token. An order, position or journal entry never moves from one broker to another.
- A broker joins only through a change to this vision that names it, with its terms for an unattended retail program on the operator's own account recorded, dated and linked in the terms table of `docs/operator-reference.md`. The model providers' terms this vision relies on are recorded there too.

## Live orders come only from what the operator signed, approved or typed

- Every live buy the loop sends by itself comes from one of two sources: a strategy the operator has signed, such as a lab result signed into the registry, whose fixed rules decide the buy with no session plan needed, or a Codex session plan the operator approved for that session, which only sets the limits code decides within.
- A live order the operator types into the desktop app is the operator's own decision, under the same checks, caps and journal as any other order.
- No model output places or closes a live order without the operator's review or signature. Anthropic's consumer terms bar relying on Claude to buy or sell securities, so a Real engine's planner refuses Claude routes, reviewed or not. OpenAI's usage policies allow a financial action only with human review, so a Codex plan the operator has reviewed and approved may set a live session's limits.
- Inside either source, code decides each buy: the chart condition must hold in code, and the risk checks run in their fixed order.
- A live exit is decided by code, by the operator or by orders resting at the broker, never by an unreviewed model verdict.
- An exit on a position already held is not gated by a strategy, a plan or a buy signal: a stop, a target, a Flatten close or a drawdown close runs whether or not a strategy or plan is current, and whether or not the planner is paused, which is not the same as HALT.
- HALT and the kill switch block every new order the program sends, closes and Flatten included. Stops and targets already resting at the broker stay in force.
- While a broker session is down or unconfirmed, buys are refused until the account is reconfirmed. Stops and targets already resting at the broker stay in force. A close is sent only over a confirmed session, waits only for its own position's unresolved order rather than the whole journal, and is never assumed to have gone through until the broker confirms it.

## Money moves only through code that can refuse it

- A proposed buy passes the risk checks in a fixed order, and each check can only block it or shrink it.
- A change may replace those checks with a different set when every limit it enforces stays testable and fails closed.
- A model never approves an order, on Demo or live. A model may propose a buy, but a buy goes out only when its source permits it and a chart condition holds in code.
- News alone never buys.
- A stale quote, an input that cannot be read or unreadable loss state blocks the buy.
- Any failure inside the risk engine blocks the order rather than letting it through.
- The kill switch stops every new order, and the loss rules never stop a close.
- An order the operator types into the desktop app passes the same checks and the same journal as one the plan proposes.

## Real money is opt-in, capped and held until armed

- Demo is the default, and an engine trades only the account it was started with.
- A Real engine, on any broker, sends no order until it is started armed.
- Each of its first ten orders waits for the operator's approval, which the operator may waive only after a clean week of runs on that same broker's Demo engine.
- A waived approval still meets the same caps, and an approval covers only the decision that asked for it.
- Its limits are set in its own config file, and a loader refuses any value looser than the Real caps.
- A Real engine values, limits and closes only the positions its own orders opened.

## Every order is recorded before it is sent and sent at most once

- An order is saved to the journal before it goes out, and it is sent at most once.
- An order whose outcome is unknown is never sent again; it is looked up or held until it can be settled.
- A restart resumes from the journal, and unresolved intents are listed in the order they were saved.
- A close or a buy that cannot be matched to its saved intent is held, never assumed.

## Trading follows the exchange calendar and each broker's rules

- Buys and closes happen only in each market's regular session, and the session is read again at the moment of the write.
- Holidays, early closes and one-off closures come from the exchange's calendar, so a daily bar dated a closed day is not a session.
- The churn brakes apply to Demo and live alike, on every engine, as the app's own limits against scalping: one order per stock an hour, no re-entry for four hours after a close, and no buys after three stop-loss exits in a day. eToro's terms ban scalping; the brakes are not a claim that other brokers' terms say the same.
- A change that relaxes the churn brakes on Demo is resisted.
- A schedule that would decide a stock more often than those brakes allow is refused when it is saved.

## Keys, sign-ins and data stay where the operator put them

- Broker keys and tokens are read from the system's key store (Windows Credential Manager, or the Secret Service keyring on Linux), and an environment variable never replaces a stored key. The program never stores a broker password.
- Each broker sign-in is the operator's own. The operator signs in personally when the broker asks for it, and the program never automates the sign-in, its password or its two-factor step. IB Gateway asks for a two-factor sign-in each week.
- Reconnecting after IB Gateway's daily restart, or renewing a session the operator opened, such as refreshing a Saxo token, is not automating a sign-in.
- No broker value reaches a model: not market data, and not account, position, order or execution figures. The one exception, until the licensed feed switch, is eToro's data: on the eToro Demo engine the planner and Jev, the news and chart screening model, still read snapshots built from eToro's bars and quotes, and a Real engine may do the same only once eToro gives written permission.
- Before a broker's market data feeds the loop, the operator confirms that the broker permits automated use of that feed for this account, and that any written permission the data supplier or exchange requires for automated use is in place. Permission to use data in code is separate from clearance to send it to a model, and neither is permission to trade.
- Licensed market data is not sent to a model until written, dataset-specific clearance is recorded for that deployment.
- A read-only probe sends no order.
- The ops monitor can only switch HALT or FLATTEN on, and it may clear a HALT it set itself once its readings have been clean for thirty minutes; it never clears a HALT an operator set.

## Research proposes and deterministic code decides

- Models may propose trading ideas and draft lab templates, but they never run code of their own.
- The lab's gates are deterministic and use no AI model, and a model's verdict never stands in for them.
- Approval of a lab result is a signed act by the operator.
- An idea from the lab trades only once the operator has signed its lab result into the registry. An approved Codex session plan is the other live source, and AI session plans keep running on Demo.
- The lab may add template kinds, each under the same gates and the same multiple-testing bar.

## Scope

- It is not financial advice, and nothing it shows or does recommends buying or selling anything.
- It is not a hosted service: it trades only while the operator runs it, nothing starts at sign-in, and closing the window stops the loop.
- It is not a multi-user product: one data folder runs one engine at a time.
- It is not self-updating or code-signed, and each release is built by hand.
- It is not a place to test other people's ideas; the lab tests only the templates the repository holds.
- It is not a simulated broker for people without a broker account.
- It is multi-broker only under the multi-broker rule above.
- It sends data only to the brokers, the market and filing sources, and the model providers the operator configured. No broker value goes to a model, apart from the eToro exception above.

A change aligns when it adds a gate that can only block or shrink an order, makes an order easier to recover from the journal, narrows what leaves the computer, or makes the loop trade live only on signed lab results, signed strategies and approved Codex session plans.

A change should be resisted when it:

- lets a model approve an order, on Demo or live;
- lets unreviewed model output place or close a live order, or lets Claude decide a live order, reviewed or not;
- lets a live buy the loop sends by itself come from an unsigned strategy or an unapproved plan;
- lets an exit wait on a buy signal or a plan, or lets an order pass HALT or the kill switch;
- lets a clean week on one broker waive another broker's first ten approvals, turns a Real engine on without arming, or lets a waived approval exceed the Real caps;
- stores a broker password or automates a broker sign-in;
- sends any broker value to a model beyond the eToro exception, or eToro values from a Real engine without eToro's written permission;
- lets an order of unknown outcome be sent again;
- runs the loop when the operator did not start it, or relaxes the churn brakes on Demo;
- adds a broker outside the multi-broker rule, or makes Webull UK a live broker.
