# Saxo UK in the desktop app

The Saxo window uses the same engine-card layout as IBKR. It opens separately; the default eToro window and `--ibkr` still work as before. Closing the Saxo window stops both engines and closes any local dashboard windows.

## Replay without an account

Use `npm --prefix desktop run desktop -- --saxo --saxo-recordings <folder> --data <scratch folder>` with offline `sim.json` and `live.json` recordings. Each recording supplies `at` (the timestamp for the replay) and `broker` (the replies accepted by `createSaxoStandIn`). Optional `oauth` fields specify the token lifetimes, `replies` match HTTP method and path to a recorded status and body, and `prechecks` replay cost checks without submitting an order. The source test's `desktop/test/recorded-saxo.ts` creates a complete example. Do not put account credentials or real journals in a recording.

The replay reads no key store and uses only loopback. Under the scratch folder it keeps `data-saxo-sim` and `data-saxo-live` with recorded owner stamps. Choose **Start held** on Saxo Live to read without order writes. **Arm recorded Live** requires explicit confirmation; it enables simulated orders only. Saxo Sim has no Live order approvals. Each card's HALT, typed Resume and confirmed Flatten act on its own engine. A watchdog HALT holds both. Inspect each engine's **Orders**, **Fills** and **Not settled** separately.

## Sign-in and legal notices

Read Saxo's application-development terms and set up the app before connecting an account. Start the desktop with `--saxo` and `--saxo-sim-account <AccountKey>` or `--saxo-live-account <AccountKey>`, or both. Use the OS key-store setup in [Saxo adapter](saxo-adapter.md); never supply a key or password to the desktop launcher. Saxo Live defaults to the GBP Stocks and Shares ISA in cash-only mode. Broker order writes remain disabled. Replay's **Replay browser sign-in** uses its stand-in and never opens an external browser.

**Open browser to sign in** opens only Saxo's HTTPS authorization endpoint for the selected engine. Complete sign-in yourself in the browser. The window shows session confirmation, access and refresh deadlines, the Monday reminder, and whether quote entitlement or a 403 read-only response paused the session. Resting protections are not removed during a pause.

Configured desktop engines keep journals under `saxo-desktop-accounts`, in a separate bound folder for each engine and AccountKey. They do not adopt earlier unbound CLI or replay history. Before the engine polls, choose **Confirm feed permission** on that card. Confirm only when Saxo permits automated use for that account and you have any written permission the data supplier or exchange requires. A previously confirmed session and saved permission let that same engine start without a fresh browser sign-in. This does not allow order writes or sending broker data to models. The local dashboard uses the owning card’s typed **Resume** to turn off HALT or Flatten.

When Saxo returns a pre-trade disclaimer, open **Review** on its card or **Local approval dashboard**. Read to the end, fill the conditions Saxo specifies and explicitly press Saxo's acceptance button. A blocking or unsupported notice is read-only. Dismissal sends no response. An accepted response is sent once to `POST /dm/v2/disclaimers`, the endpoint in [Saxo's API reference](https://www.developer.saxo/openapi/referencedocs/dm/v2/disclaimermanagement/post__dm_disclaimers). It does not submit or retry the blocked order. A disclaimer that Saxo requires again still blocks unattended buying. An unconfirmed session, changed credentials or expired review cannot accept an old notice.
