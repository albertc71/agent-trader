# Vision

`agent-trader` exists so that one operator can let AI analysts plan a day's trades on their own eToro account without an order leaving the computer unless code has checked it.
It serves that operator, who runs it on a Windows or Linux computer against a Demo account or a capped Real account.
It turns a plan, live quotes and news into an order that the code approves, or into a recorded refusal.
It owns exactly one thing: the path from a proposed order to eToro, and the checks it must pass first.

## Money moves only through code that can refuse it

- A proposed buy passes the risk checks in a fixed order, and each check can only block it or shrink it.
- A change may replace those checks with a different set when every limit it enforces stays testable and fails closed.
- A model may propose a buy, but a buy goes out only when the plan permits it and a chart condition holds in code.
- News alone never buys.
- A stale quote, an input that cannot be read or unreadable loss state blocks the buy.
- Any failure inside the risk engine blocks the order rather than letting it through.
- The kill switch stops every new order, and the loss rules never stop a close.
- An order the operator types into the desktop app passes the same checks and the same journal as one the plan proposes.

## Real money is opt-in, capped and held until armed

- The Demo account is the default, and an engine trades only the account it was started with.
- A Real engine sends no order until it is started armed.
- Each of its first ten orders waits for the operator's approval, which the operator may waive after a clean week of Demo runs.
- A waived approval still meets the same caps, and an approval covers only the decision that asked for it.
- Its limits are set in its own config file, and a loader refuses any value looser than the Real caps.
- A Real engine values, limits and closes only the positions its own orders opened.

## Every order is recorded before it is sent and sent at most once

- An order is saved to the journal before it goes out, and it is sent at most once.
- An order whose outcome is unknown is never sent again; it is looked up or held until it can be settled.
- A restart resumes from the journal, and unresolved intents are listed in the order they were saved.
- A close or a buy that cannot be matched to its saved intent is held, never assumed.

## Trading follows the exchange calendar and the broker's rules

- Buys and closes happen only in each market's regular session, and the session is read again at the moment of the write.
- Holidays, early closes and one-off closures come from the exchange's calendar, so a daily bar dated a closed day is not a session.
- The churn brakes apply to Demo and Real alike, and keep the app inside the broker's ban on scalping: one order per stock an hour, no re-entry for four hours after a close, and no buys after three stop-loss exits in a day.
- A change that relaxes the churn brakes on Demo is resisted.
- A schedule that would decide a stock more often than those brakes allow is refused when it is saved.

## Keys and licensed data stay where the operator put them

- Broker keys are read from the system's key store (Windows Credential Manager, or the Secret Service keyring on Linux), and an environment variable never replaces a stored eToro key.
- Licensed market data is not sent to a model until written, dataset-specific clearance is recorded for that deployment.
- A read-only probe sends no order.
- The ops monitor can only switch HALT or FLATTEN on, and it may clear a HALT it set itself once its readings have been clean for thirty minutes; it never clears a HALT an operator set.

## Research proposes and deterministic code decides

- Models may propose trading ideas and draft lab templates, but they never run code of their own.
- The lab's gates are deterministic and use no AI model, and a model's verdict never stands in for them.
- Approval of a lab result is a signed act by the operator.
- The trading loop trades only ideas whose lab result the operator has signed into the registry.
- The lab may add template kinds, each under the same gates and the same multiple-testing bar.

## Scope

- It is not financial advice, and nothing it shows or does recommends buying or selling anything.
- It is not a hosted service: it trades only while the operator runs it, nothing starts at sign-in, and closing the window stops the loop.
- It is not a multi-user product: one data folder runs one engine at a time.
- It is not self-updating or code-signed, and each release is built by hand.
- It is not a place to test other people's ideas; the lab tests only the templates the repository holds.
- It is not a simulated broker for people without an eToro account.
- It is not a multi-broker product: eToro is the only broker until this vision changes.
- It sends data only to the broker, the market and filing sources, and the model providers the operator configured.

A change aligns when it adds a gate that can only block or shrink an order, makes an order easier to recover from the journal, narrows what leaves the computer, or makes the loop trade only signed lab results.
A change should be resisted when it lets a model approve an order, lets an order of unknown outcome be sent again, turns a Real engine on without arming, lets a waived approval exceed the Real caps, runs the loop when the operator did not start it, relaxes the churn brakes on Demo, or adds a second broker.
