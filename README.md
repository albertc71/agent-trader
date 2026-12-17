# agent-trader

![agent-trader, a multi-agent trader for eToro's Demo account](docs/media/banner.png)

A multi-agent trader for eToro with a Windows desktop app. It trades eToro's Demo account unless it is started as a Real engine, which sends no order until it is also started armed. AI analysts write each session's plan in a window before London and New York open, a buy goes out only when the plan allows it and the chart and the risk gates agree, and every order is saved to a journal before it is sent and sent at most once.

https://github.com/user-attachments/assets/c5d37253-f041-4afb-96ed-e48ba0e8bc19

The clips below come from the desktop app running on recorded eToro answers, not a live account.

## Add it to your computer

Requirements: Node 22.18 or newer, on Windows or Linux. The desktop app runs on Windows; on Linux, run the engine with `npm start`, which keeps its keys in the desktop's keyring (see Keys and commands below).

On Windows, storing or reading keys also needs the [Microsoft Visual C++ Redistributable](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist), which many PCs already have. Without it, `npm start` on recorded answers and the desktop app still start, and `npm run keys:store` stops with a message naming what to install.

```
git clone https://github.com/albertc71/agent-trader.git
cd agent-trader
npm install
npm --prefix desktop install
npm test                  # unit tests and the formal checks; no keys needed
npm run keys:store        # your eToro Demo keys, see Keys and commands below
npm run desktop           # the desktop app
```

`npm start` runs the same trading loop with a local dashboard on `127.0.0.1:3000` instead of the app. The planner and the Jev screen need their own keys or subscription sign-ins.

`npm run desktop -- --ibkr` opens the separate [Interactive Brokers desktop replay](docs/ibkr-desktop.md), which runs the Paper and Live engines on recorded answers without an IBKR connection.

## Update it

`git pull`, then `npm install` and `npm --prefix desktop install` again. The app does not update itself.

## Safety

- **Demo by default.** An engine trades the account it starts with and never another. Without `--env real` it is the Demo engine, and its transport refuses every route outside the Demo account's list in `src/broker/adapters/etoro/routes.ts`, Real-money routes included.
- **Real orders held until armed.** A Real engine reads its account but sends no order unless it is started with `--arm-real-orders`. Do not arm one yet: the code does not meet the live-trading rules in `VISION.md`, as [Real engine](docs/operator-reference.md#real-engine) explains.
- **Keys stay on your computer.** The engines read eToro keys from the system's key store alone: Windows Credential Manager, or on Linux the desktop session's Secret Service keyring. The Finnhub, TypeSafe and Anthropic keys come from that store too, unless `FINNHUB_API_KEY`, `TYPESAFE_API_KEY` or `ANTHROPIC_API_KEY` is set for a run.
- **Not financial advice.** This is experimental software, provided as is under the MIT licence, with no warranty. Nothing it shows or does is a recommendation to buy or sell anything.

## What it does

- **Overview.** Whether the engine is trading, watching or stopped, whether London and New York are open, the next plan's time, equity, day P&L, AI spend against its cap and open positions. "Not answering" marks values as the last known ones.

  <img src="docs/media/desktop-overview.webp" alt="The Overview screen shows engine status, market hours, the next plan, equity, day P&L and open positions" width="800">

- **Plans.** Today's UK and US session plans, each filterable by stock and rating.

  <img src="docs/media/desktop-plans.webp" alt="The Plans screen with the UK and US session plans, filtered by rating and then by stock" width="800">

- **Orders.** Three tabs: All orders, Fills and Not settled. Not settled holds orders waiting for a venue answer and orders you must check yourself. Refused means the request was stopped locally or refused by the broker.

  <img src="docs/media/desktop-orders.webp" alt="The Orders screen switching between All orders, Fills and Not settled, with the buy's state and order number" width="800">

- **Signals.** A five-minute candle chart for each watched stock, with its chart checks and its fills, drawn with TradingView Lightweight Charts. The clip shows AAPL's candles, its chart check and the buy's fill.

  <img src="docs/media/desktop-signals.webp" alt="The Signals screen: AAPL's five-minute candles with a chart check and the buy's fill marked on the chart, and the chart check table below" width="800">

- **Risk.** Read-only limits, loss state, the HALT switch and the risk gates. Each buy passes nine gates in order, and each gate may only block it or shrink its size.

  <img src="docs/media/desktop-risk.webp" alt="The Risk screen showing limits, loss state, the HALT switch and the risk gates" width="800">

- **Activity.** The latest engine events, filterable by kind and by stock.

  <img src="docs/media/desktop-activity.webp" alt="The Activity screen with a kind filter chosen, then cleared" width="800">

- **HALT, Resume and Flatten.** HALT is one click and stops every new order. Resume needs `RESUME` typed and is refused while a `HALT` file exists in the data folder. Flatten asks once, then cancels the app's own resting orders and closes every Demo position. On a Real app Flatten only requests closes: an engine not armed with `--arm-real-orders` sends nothing, and each close waits for your approval of the first orders.

  <img src="docs/media/desktop-halt-resume.webp" alt="HALT turned on, then Resume refused while a HALT file exists, then Resume after RESUME is typed" width="800">

  <img src="docs/media/desktop-flatten.webp" alt="The Flatten confirmation, then the Flatten banner and the close on the Orders screen" width="800">

- **Models.** The planner mode and each role's provider, model and effort. A save is checked by the same loaders `npm start` uses and applies after **Restart engine**.

  <img src="docs/media/desktop-models.webp" alt="The Models screen changing the planner mode and the manager's effort, then saving" width="800">

- **Schedule.** When buys are decided: a preset, or a cron you write and read back in words. The screen's default preset is twice a day; the Demo engine ships with every check. A schedule the engine would refuse is not saved.

  <img src="docs/media/desktop-schedule.webp" alt="The Schedule screen: a preset chosen, a cron refused for firing every 15 minutes, then a valid cron saved" width="800">

- **Command palette.** `Ctrl+K` opens the palette with the controls and the screens, and matches terms such as "Run tick" and "Jev". From two characters it also finds positions, plans, orders, fills, risk gates and events by stock, order number or words, such as `aapl buy`.

  <img src="docs/media/desktop-palette.webp" alt="The Ctrl+K palette filtered to Run tick, then Overview chosen with Enter" width="800">

- **Watchdog.** The app restarts an engine whose heartbeat has been missing for two minutes during a London or New York session, and on the third restart within an hour it switches HALT on first. Its log is `watchdog.log` in the data folder. Not clipped: a real stall is not recorded.

- **Narrow windows.** Below 900 px wide the sidebar shrinks to icons.

  <img src="docs/media/desktop-narrow.webp" alt="The app at a narrow window width, with the sidebar as an icon rail" width="800">

## Engines

`npm run desktop -- --env real` opens a Real app beside the Demo one, with its own window profile, data folder, configs and dashboard on `127.0.0.1:3001`. Its footer reads "Real, orders held" until it is started with `--arm-real-orders`. Its first 10 orders wait for your approval on that dashboard. Do not arm it yet; [Real engine](docs/operator-reference.md#real-engine) says why. Not clipped: the clips use recorded answers for the Demo account only, and none are recorded for the Real app.

## Keys and commands

Each key command writes its entries to the key store and prints entry names only, never a key. On Windows the store is Credential Manager; on Linux it is the desktop session's Secret Service keyring (such as GNOME Keyring or KWallet) under the service `agent-trader`. The keyring must be running and unlocked when a key is stored and while the engine runs. Without one, a store command fails and the engine sends nothing.

On Windows the module that reaches Credential Manager needs the Microsoft Visual C++ Redistributable. On a PC without it, every key command stores nothing: `npm run keys:store` exits with a message naming the redistributable and Microsoft's download page, and the other key commands exit with code 4, a failed key store write. An engine that needs keys shows that message and sends no broker request or order.

- `npm run keys:store` writes the Demo eToro keys from `ETORO_APPLICATION_KEY`, `ETORO_DEMO_READ_KEY`, `ETORO_DEMO_WRITE_PUBLIC_KEY` and `ETORO_DEMO_WRITE_PRIVATE_KEY`. It writes nothing when a value is missing.
- `npm run keys:store -- --env real` writes the Real eToro pairs from `ETORO_REAL_READ_PUBLIC_KEY`, `ETORO_REAL_READ_PRIVATE_KEY`, `ETORO_REAL_WRITE_PUBLIC_KEY` and `ETORO_REAL_WRITE_PRIVATE_KEY`. It refuses a Real value equal to a stored Demo value, and a Real engine refuses to start on such keys.
- `npm run keys:store-claude` writes the Anthropic key from `ANTHROPIC_API_KEY`.
- `npm run keys:store-typesafe` writes the TypeSafe key from `TYPESAFE_API_KEY`.
- `npm run keys:store-finnhub` writes the Finnhub key from `FINNHUB_API_KEY`.
- `npm run keys:store-llm -- <provider>` writes one LLM provider key from its variable: `openai` (`OPENAI_API_KEY`), `xai` (`XAI_API_KEY`), `google` (`GEMINI_API_KEY`) or `anthropic-api` (`ANTHROPIC_API_KEY`). `npm run keys:store-llm -- openai-compatible <endpoint>` writes `LLM_API_KEY` for an endpoint you give.

```
npm start                       # the trading loop and dashboard on 127.0.0.1:3000
npm run risk -- show            # limits, kill switch, loss state, AI spend
npm run plan -- status          # planner routes and their keys
npm run orders -- list          # unresolved orders
```

## Offline platform checks

See [platform checks](docs/platform-checks.md) before running `npm run platform`, or `npm run platform:windows` for a Windows 11 test machine. It is a disposable recorded test, not a normal broker launch. A missing isolation boundary or desktop window blocks coverage.

## Files

`desktop/` holds the Electron app: `desktop/src/main.ts` opens the window, `desktop/src/panel/` draws the screens, and `desktop/test/desktop.e2e.test.ts` drives every screen on recorded answers. `src/` holds the engine: `src/broker/adapters/etoro/` the eToro adapter, `src/risk/` the risk engine, `src/planner/` the planner, `src/jev/` the fast screen, `src/loop/` the trading loop and `src/watchdog/` the watchdog. `config/` holds the risk, planner, LLM and schedule files.

The detailed rules for the engine, the desktop app, the keys and the command-line tools are in [docs/operator-reference.md](docs/operator-reference.md). `AGENT_TRADER_CLIP_DISPLAY=<display> node desktop/intro/record-clips.mjs` records the clips above on a Linux X11 display that is already running, with `xdotool` and ffmpeg built with libwebp. The intro video and the banner come from `node desktop/intro/capture-screens.ts`, then `node desktop/intro/render.ts`; the operator reference says how.

## Not clipped

The research lab (`npm run lab`), the research plane (`npm run research`), the Ops monitor (`npm run ops`) and the eToro probes are command-line tools with no window, so they have no clip. Their rules are in `src/lab/`, `src/research/`, `src/ops/` and `src/broker/adapters/etoro/`.

## License

[MIT](LICENSE)
