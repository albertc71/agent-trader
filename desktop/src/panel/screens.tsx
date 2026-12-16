// The screens show the engine's state and stored history, chart, route settings and schedule.
import * as React from "react"

import { RotateCcwIcon, SaveIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

import type { SessionPlan } from "../../../src/planner/schema.ts"
import type { LivePlanReview } from "../../../src/real/session-plan.ts"
import { PriceChart } from "./chart"
import { HistoryTable } from "./history"
import { displayStatus, engineStatus, fixed, microsUsd, planTime, request, signedUsd, time, usd, type Routes, type TraderState, type View } from "./model"
import { usePanel, useDestination, type ErrorLink, type Target } from "./panel-state"
import { Schedule } from "./schedule"
import { Cap, DataTable, Metric, Mono, Section, Term } from "./parts"
import { activitySummary, bpsTitle, directions, entries, events, exits, modeName, modes, orderKinds, orderStates, pauseReason, planProgress, riskKinds, roleName, signedSignal, stockName, terms, triggers, venueName } from "./words"

function Screen({ id, active = true, children }: { id: View | "loading"; active?: boolean; children: React.ReactNode }) {
  return <div hidden={!active} id={active ? `screen-${id}` : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-[18px] *:shrink-0">{children}</div>
}

const grid = "grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3"

function StatusLine({ t, go, engineError }: ScreenProps) {
  const { markets, plans, status, aiPausedFor } = t
  const last = t.lastLoopError
  const error = status.lastError ? { message: status.lastError, title: status.lastError } : last && {
    message: `${time(last.at, true)} · ${activitySummary(last)}`, title: last.summary, detail: last.detail, symbol: last.symbol,
  }
  const running = engineStatus(t, engineError) === "Running"
  const progress = plans.next?.status && planProgress[plans.next.status]
  return (
    <div data-testid="status-line" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs [overflow-wrap:anywhere]">
      <strong>{displayStatus(t, engineError)}</strong>
      <span>London {markets.uk ? "open" : "closed"} · New York {markets.us ? "open" : "closed"}</span>
      {aiPausedFor ? <span title={aiPausedFor}>AI planner paused · {pauseReason(aiPausedFor)}</span> : running && plans.next ? (
        <span title={progress?.title ?? "Scheduled plan · London time"}>Next plan: {plans.next.market.toUpperCase()}, {progress?.text ?? (plans.next.at ? planTime(plans.next.at) : "due now")}</span>
      ) : null}
      {error ? (
        <button title={error.title} className="text-left font-semibold text-destructive-foreground underline underline-offset-2" onClick={() => {
          go("activity", error)
          document.getElementById("screen-activity")?.scrollTo(0, 0)
        }}>Last error: {error.message}</button>
      ) : <span className="text-muted-foreground">No errors</span>}
    </div>
  )
}

type ScreenProps = { t: TraderState; target?: Target; go: (view: View, linkedError?: ErrorLink) => void; engineError: string | null }

function Overview({ t, go, engineError, target }: ScreenProps) {
  const a = t.account
  const engine = engineStatus(t, engineError)
  const positions = a.cashCents === null ? null : a.positions
  const spendUsd = t.spend.dayMicros / 1e6
  return (
    <>
      <StatusLine t={t} go={go} engineError={engineError} />
      <div className={grid}>
        <Metric testId="equity" label="Equity" value={usd(a.equityCents)} sub={`Cash ${usd(a.cashCents)} · day start ${usd(a.dayStartCents)}`} />
        <Metric testId="pnl" label="Day P&L" value={signedUsd(a.pnlCents)} tone={a.pnlCents == null ? undefined : a.pnlCents >= 0 ? "good" : "bad"} sub={`Peak ${usd(a.peakCents)}${a.drawdownHalted ? " · drawdown halt" : a.dayPaused ? " · day paused" : ""}`} />
        <Metric
          testId="spend"
          label="AI spend today"
          value={microsUsd(t.spend.dayMicros)}
          sub={<div className="flex flex-col gap-1.5"><span>of the US${t.spend.capUsd.toFixed(2)} daily cap</span><Progress value={Math.min(100, (spendUsd / t.spend.capUsd) * 100)} aria-label="AI spend against the daily cap" /></div>}
        />
        <Metric testId="positions-count" label="Positions" value={`${positions?.length ?? "--"} / ${t.limits.maxPositions}`} sub={<><Term name="Unresolved" /> {t.orders.unresolved.length} · <Term name="Jev escalations" /> {t.jev.escalationsToday} / {t.jev.maxEscalationsPerDay}</>} />
      </div>
      <Section title="Open positions" description={`On ${venueName(t.engine.venue)}${t.engine.recorded ? ", recorded answers" : ""} · as of ${time(a.at, true)}`} testId="positions">
        {positions === null ? <Skeleton className="h-16" /> : (
          <DataTable
            key={target?.visit}
            label="Open positions"
            columns={["Position", "Stock", "Units", "Open", "Price", "Stop", "Target", "Value"]}
            rows={positions}
            marked={target?.kind === "positions" ? positions.find(p => p.positionId === target.key) : undefined}
            empty="No open positions."
            cells={p => [
              <Mono>{p.positionId}</Mono>,
              <span title={p.instrument ?? `position:${p.positionId}`}><Mono>{stockName(p.symbol)}</Mono></span>,
              p.units ?? "--", p.openRate ?? "--", p.currentPrice ?? "--", p.stopLossRate ?? "--", p.takeProfitRate ?? "--", usd(p.valueCents),
            ]}
          />
        )}
      </Section>
      <Section title="Engine" testId="engine">
        <div className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs [overflow-wrap:anywhere]">
          <span className="text-muted-foreground">Status</span><span>{engine}</span>
          <span className="text-muted-foreground">Started</span><span>{time(t.status.startedAt, true)}</span>
          <span className="text-muted-foreground"><Term name="Last tick" /></span><span id="last-tick">{time(t.status.lastTickAt, true)}</span>
          <span className="text-muted-foreground"><Term name="Last reconcile" /></span><span>{time(t.status.lastReconcileAt, true)}</span>
          <span className="text-muted-foreground">Data folder</span><Mono>{t.engine.dataDir}</Mono>
          {/* The planner and Jev run inside the engine, so while it is stopped or not answering they show its status, not their last known state. */}
          <span className="text-muted-foreground"><Term name="Planner and Jev" /></span><span>{engine !== "Running" ? engine : t.aiPausedFor ? <span title={t.aiPausedFor}>Paused · {pauseReason(t.aiPausedFor)}</span> : "Running"}</span>
        </div>
      </Section>
    </>
  )
}

function PlanCard({ label, plan, symbol, review }: { label: string; plan: SessionPlan | null; symbol?: string; review?: LivePlanReview | null }) {
  const { actions, ui } = usePanel()
  return (
    <Section
      title={label}
      testId={`plan-${label.slice(0, 2).toLowerCase()}`}
      description={plan ? plan.marketView : "No plan for today yet."}
      action={plan ? <Badge variant="brand"><span title={plan.mode}>{plan.liveCodexDraft ? "Codex CLI" : modes[plan.mode]}</span> · <span title={plan.trigger}>{triggers[plan.trigger]}</span></Badge> : undefined}
    >
      <div hidden={!plan} className="flex flex-col gap-2">
        <DataTable
          label={`${label} stocks`}
          columns={["Stock", "Rating", "Conviction", "Entry", "Share", "Thesis"]}
          rows={plan ? Object.values(plan.stocks) : []}
          marked={plan && symbol ? plan.stocks[symbol] : undefined}
          stock={s => s.symbol}
          kind={s => s.rating}
          kindLabel="rating"
          empty="The plan names no stocks."
          cells={(s) => [<Mono>{s.symbol}</Mono>, s.rating, fixed(s.conviction), <span title={s.entryCondition}>{entries[s.entryCondition]}</span>, `${s.positionSharePct}%`, s.thesis]}
        />
        {plan?.noTradeReasons.length ? <p className="text-xs text-muted-foreground">No trade: {plan.noTradeReasons.join("; ")}</p> : null}
        {plan && review && <div className="flex flex-wrap items-center gap-3" aria-label={`${label} live plan approval`}>
          <p className="text-sm" role="status">{review.status === "approved" ? "Approved for this session. Order checks still apply."
            : review.status === "closed" ? "Not approved. This session plan cannot place buys." : `Approval closes at ${review.deadline}, before the session starts.`}</p>
          {review.status === "pending" && <Button variant="outline" size="sm" disabled={ui.busy !== null}
            onClick={() => void actions.approvePlan(plan.market, review.id)}>Approve {plan.market.toUpperCase()} session plan</Button>}
        </div>}
        {plan && <p className="text-xs text-muted-foreground">Generated {time(plan.generatedAt, true)} · {plan.usage.calls} calls · {microsUsd(plan.usage.costMicros)}</p>}
      </div>
    </Section>
  )
}

function StoredPlan({ target, back }: { target: Target; back: () => void }) {
  const [plan, setPlan] = React.useState<SessionPlan | null>()
  React.useEffect(() => {
    let cancelled = false
    request("trader.search", { list: "plans", limit: 1, from: Number(target.key) }).then(
      page => { if (!cancelled) setPlan(page.rows[0]?.plan ?? null) },
      () => { if (!cancelled) setPlan(null) },
    )
    return () => { cancelled = true }
  }, [target])
  return (
    <>
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" onClick={back}>Back to today</Button>
        <Cap>{plan ? `Plan for ${plan.date}` : plan === null ? "Plan unavailable" : "Reading plan…"}</Cap>
      </div>
      {plan && <PlanCard label={`${plan.market.toUpperCase()} session`} plan={plan} symbol={target.symbol} />}
    </>
  )
}

function Plans({ t, target, go }: ScreenProps) {
  return (
    <>
      <div hidden={!!target} className="flex flex-col gap-3">
        <Cap>Plans for {t.plans.today}</Cap>
        <PlanCard label="UK session" plan={t.plans.uk} review={t.plans.liveReview?.uk} />
        <PlanCard label="US session" plan={t.plans.us} review={t.plans.liveReview?.us} />
      </div>
      {target && <StoredPlan key={`${t.engine.startedAt}:${target.visit}`} target={target} back={() => go("plans")} />}
    </>
  )
}

const orderStock = (row: { symbol: string | null }) => stockName(row.symbol)

function Orders({ t, target, go }: ScreenProps) {
  const [tab, setTab] = React.useState("journal")
  React.useLayoutEffect(() => {
    if (target) setTab(target.kind === "fills" ? "fills" : "journal")
  }, [target])
  const intents = {
    columns: ["Kind", "Stock", "State", "Order", "Updated", "Detail"],
    stock: orderStock,
    kind: (i: TraderState["orders"]["recentIntents"][number]) => i.kind,
    kinds: orderKinds,
    cells: (i: TraderState["orders"]["recentIntents"][number]) => [
      <span title={i.kind}>{orderKinds[i.kind]}</span>,
      <span title={i.subject}><Mono>{orderStock(i)}</Mono></span>,
      <Badge title={i.state} className="h-auto whitespace-normal" variant={
        i.state === "rejected" || i.state === "refused" ? "destructive" :
        i.state === "unknown" || i.state === "terminal-partial" ? "warning" : "secondary"
      }>{orderStates[i.state]}</Badge>,
      <Mono>{i.orderId ?? "--"}</Mono>, time(i.updatedAt, true), i.detail ?? "",
    ],
  }
  return (
    <Tabs value={tab} onValueChange={setTab} className="min-w-0">
      <TabsList>
        <TabsTrigger value="journal" title="Order journal">{terms["Order journal"]}</TabsTrigger>
        <TabsTrigger value="fills">Fills</TabsTrigger>
        <TabsTrigger value="unresolved" title="Unresolved">{terms.Unresolved} ({t.orders.unresolved.length})</TabsTrigger>
      </TabsList>
      <TabsContent value="journal" keepMounted>
        <Section title={<Term name="Order journal" />}>
          <HistoryTable list="orders" t={t} target={target} back={() => go("orders")} active={tab === "journal"} {...intents}
            label={terms["Order journal"]} rows={t.orders.recentIntents} empty={<Term name="No order intents recorded yet." />} />
        </Section>
      </TabsContent>
      <TabsContent value="fills" keepMounted>
        <Section title={<>Fills, <Term name="Slippage" lowercase /> and realized P&amp;L</>} testId="fills">
          <HistoryTable list="fills" t={t} target={target} back={() => go("orders")} active={tab === "fills"}
            label="Fills"
            columns={["Time", "Kind", "Stock", "Units", "Price", "Slippage", "P&L", "Why", "Code / config"]}
            rows={t.orders.fills}
            stock={orderStock}
            kind={f => f.kind}
            kinds={orderKinds}
            empty="No fills recorded yet."
            cells={f => [
              time(f.executedAt, true), <span title={f.kind}>{orderKinds[f.kind]}</span>,
              <span title={f.kind === "open" ? `instrument:${f.instrument}` : `position:${f.positionId}`}><Mono>{orderStock(f)}</Mono></span>,
              f.units, f.price,
              f.slippageBps == null ? "--" : <span title={bpsTitle}>{f.slippageBps.toFixed(2)} bps</span>,
              f.realizedPnlCents == null ? "--" : signedUsd(f.realizedPnlCents),
              f.kind === "open" ? <>
                {signedSignal(f.strategyId) !== null ? <>Signal {signedSignal(f.strategyId)}</> : reason(entries, f.entryCondition)}
                {f.conviction != null && <> · <Term name="Conviction" /> {fixed(f.conviction)}</>}
              </> : reason(exits, f.exitReason),
              <span title={`Git commit: ${f.gitHead ?? "--"} · Risk configuration SHA-256: ${f.riskConfigSha256 ?? "--"}`}>
                <Mono>{`${(f.gitHead ?? "--").slice(0, 8)} / ${(f.riskConfigSha256 ?? "--").slice(0, 8)}`}</Mono>
              </span>,
            ]}
          />
        </Section>
      </TabsContent>
      <TabsContent value="unresolved" keepMounted>
        <Section title={<Term name="Unresolved" />}>
          <DataTable {...intents} rows={t.orders.unresolved} label={terms.Unresolved} empty={<Term name="No unresolved orders." />} />
        </Section>
      </TabsContent>
    </Tabs>
  )
}

function reason(words: Record<string, string>, value: string | null) {
  return value ? <span title={value}>{words[value] ?? value}</span> : "--"
}

function Signals({ t }: { t: TraderState }) {
  return (
    <>
      <Section title="Five-minute chart" description={<>Stored bars with fills and <Term name="Jev chart screens" lowercase /></>} testId="chart-section">
        <PriceChart tick={t.status.lastTickAt} />
      </Section>
      <Section title={<Term name="Jev news screens" />} testId="jev-news">
        <HistoryTable list="news" t={t}
          label={terms["Jev news screens"]}
          columns={["Time", "Stock", "Direction", "Material", "Contradicts", "Escalate", "Headline"]}
          rows={t.jev.newsScreens}
          stock={n => n.symbol}
          kind={n => n.direction}
          kinds={directions}
          empty={<Term name="No Jev news screens recorded yet." />}
          cells={n => [time(n.screenedAt, true), <Mono>{n.symbol}</Mono>, <span title={n.direction}>{directions[n.direction]}</span>, fixed(n.material), fixed(n.contradicts), fixed(n.escalate), n.headline]}
        />
      </Section>
      <Section title={<Term name="Jev chart screens" />} testId="jev-chart">
        <HistoryTable list="charts" t={t}
          label={terms["Jev chart screens"]}
          columns={["Time", "Stock", "Entry match", "Invalidated", "Cost"]}
          rows={t.jev.chartScreens}
          stock={c => c.symbol}
          empty={<Term name="No Jev chart screens recorded yet." />}
          cells={c => [time(c.screenedAt, true), <Mono>{c.symbol}</Mono>, fixed(c.entryMatch), fixed(c.invalidated), microsUsd(c.costMicros)]}
        />
      </Section>
    </>
  )
}

type RoleEdit = { provider: string; model: string; effort: string }

// Planner mode and each role's provider, model and effort. A save is checked by npm start's own
// loaders in the engine and applies when the engine restarts.
function Models({ t }: { t: TraderState }) {
  const { ui, set, actions } = usePanel()
  const [routes, setRoutes] = React.useState<Routes | null>(null)
  const [mode, setMode] = React.useState("")
  const [roles, setRoles] = React.useState<Record<string, RoleEdit>>({})
  const [saved, setSaved] = React.useState<string[] | null>(null)

  const load = React.useCallback((answer: Routes) => {
    setRoutes(answer)
    setMode(answer.mode)
    setRoles(Object.fromEntries(Object.entries(answer.roles).map(([role, r]) => [role, { provider: r.provider, model: r.model, effort: r.effort }])))
  }, [])
  React.useEffect(() => {
    request("trader.config").then(load, (error: unknown) => set({ error: error instanceof Error ? error.message : String(error) }))
  }, [load, set])

  if (!routes) return <Screen id="models"><Skeleton className="h-40" /></Screen>
  const edit = (role: string, patch: Partial<RoleEdit>) => setRoles((current) => ({ ...current, [role]: { ...current[role], ...patch } }))
  const save = async () => {
    set({ busy: "Save routes", error: null, notice: null })
    try {
      const answer = await request("trader.routes.save", { mode, roles })
      load(answer)
      setSaved(answer.changed ?? [])
      set({ busy: null, notice: answer.changed?.length ? `Saved ${answer.changed.join(" and ")}. Restart the engine to use them.` : "Nothing changed." })
    } catch (error) {
      set({ busy: null, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const running = t.status.plannerMode
  return (
    <Screen id="models">
      <Section
        title="Planner"
        description={<>Current mode · <span title={running}>{modes[running]}</span>{mode !== running && <> · <span title={mode}>{modeName(mode)}</span> applies after saving and restarting</>}</>}
        action={
          <div className="flex gap-1.5">
            <Button id="routes-save" disabled={ui.busy !== null} onClick={() => void save()}><SaveIcon data-icon="inline-start" />Save</Button>
            <Button id="engine-restart" variant={saved?.length ? "default" : "outline"} disabled={ui.busy !== null} onClick={actions.restart}><RotateCcwIcon data-icon="inline-start" />Restart engine</Button>
          </div>
        }
      >
        <div className="flex items-center gap-2">
          <label htmlFor="planner-mode" className="text-xs text-muted-foreground">Planner mode</label>
          <NativeSelect id="planner-mode" size="sm" title={mode} value={mode} onChange={(event) => setMode(event.target.value)}>
            {routes.modes.map((m) => <NativeSelectOption key={m} value={m} title={m}>{modeName(m)}</NativeSelectOption>)}
          </NativeSelect>
        </div>
      </Section>
      <Section title="Role routes" description={<><span title="providers">{modes.providers}</span> uses config/llm.json. Risk limits and the AI spend cap are read-only here.</>} testId="routes">
        <div className="flex flex-col gap-2">
          {Object.entries(roles).map(([role, r]) => (
            <div key={role} data-role={role} className="grid grid-cols-[150px_minmax(0,170px)_minmax(0,1fr)_minmax(0,110px)] items-center gap-2 max-[1000px]:grid-cols-[150px_minmax(0,130px)_minmax(0,1fr)_minmax(0,90px)]">
              <span title={role} className="text-xs">{roleName(role)}</span>
              <NativeSelect size="sm" aria-label={`${role} provider`} className="w-full" title={r.provider} value={r.provider} onChange={(event) => edit(role, { provider: event.target.value })}>
                {routes.providers.map((p) => <NativeSelectOption key={p} value={p} title={p}>{modeName(p)}</NativeSelectOption>)}
              </NativeSelect>
              <Input aria-label={`${role} model`} className="h-7" value={r.model} onChange={(event) => edit(role, { model: event.target.value })} />
              <NativeSelect size="sm" aria-label={`${role} effort`} className="w-full" value={r.effort} onChange={(event) => edit(role, { effort: event.target.value })}>
                {routes.efforts.map((e) => <NativeSelectOption key={e} value={e}>{e}</NativeSelectOption>)}
              </NativeSelect>
            </div>
          ))}
        </div>
      </Section>
    </Screen>
  )
}

function Risk({ t, target, go }: ScreenProps) {
  const l = t.limits
  const rows: Array<[string, string]> = [
    ["Per stock / gross / positions", `${l.perStockPct}% / ${l.grossPct}% / ${l.maxPositions}`],
    ["Day pause / halve / halt", `${t.real ? usd(t.real.limits.dayLossPauseCents) : `${l.dayLossPausePct}%`} / ${l.drawdownHalvePct}% / ${l.drawdownHaltPct}%`],
    ["Stop / target / leverage", `${l.stopLossPct}% / ${l.takeProfitPct}% / ${l.leverage}x`],
    ["Orders a day / AI cap", `${l.maxOrdersPerDay} / US$${l.aiDailySpendCapUsd}`],
    ["Quote age / limit band", `${l.quoteMaxAgeSeconds} s / ${l.limitBandPct}%`],
  ]
  return (
    <>
      <div className={grid}>
        <Section title={<Term name="Kill switch" />} testId="kill-switch">
          <div className="flex flex-col gap-1 text-xs">
            <Badge variant={t.killSwitch.on ? "warning" : "success"} className="w-fit">{t.killSwitch.on ? "HALT on" : "Off"}</Badge>
            {t.killSwitch.reasons.map((reason) => <span key={reason}>{reason}</span>)}
            <span className="text-muted-foreground">Flatten {t.flatten.readable ? (t.flatten.on ? `on, by ${t.flatten.by}` : "off") : "cannot be read"}</span>
          </div>
        </Section>
        <Section title="Loss state" testId="loss">
          <div className="flex flex-col gap-1 text-xs">
            <span>Day start {usd(t.account.dayStartCents)} · peak {usd(t.account.peakCents)}</span>
            <span>{t.account.drawdownHalted ? "Drawdown halt is on" : t.account.dayPaused ? "Paused for the rest of the day" : "No loss stop"}</span>
          </div>
        </Section>
      </div>
      <Section title="Limits" description={t.real ? "Active Real configuration, read only" : "config/risk.json, read only"} testId="limits">
        <div className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs [overflow-wrap:anywhere]">
          {rows.map(([name, value]) => <React.Fragment key={name}><span className="text-muted-foreground">{name}</span><Mono>{value}</Mono></React.Fragment>)}
        </div>
      </Section>
      <Section title="Risk gates" description="Approved, reduced and blocked orders" testId="risk-events">
        <HistoryTable list="risk" t={t} target={target} back={() => go("risk")}
          label="Risk gates"
          columns={["Time", "Kind", "Stock", "Gate", "Before", "After", "Limit"]}
          rows={t.orders.riskEvents}
          stock={e => e.symbol}
          kind={e => e.kind}
          kinds={riskKinds}
          empty="No orders checked yet."
          cells={e => [
            time(e.at, true),
            <Badge title={e.kind} variant={e.kind === "block" ? "destructive" : "secondary"}>{riskKinds[e.kind]}</Badge>,
            <Mono>{e.symbol}</Mono>, e.gateName === "kill switch" ? <Term name="Kill switch" /> : e.gateName,
            usd(e.beforeCents), usd(e.afterCents), e.limit,
          ]}
        />
      </Section>
    </>
  )
}

function Activity({ t, target, go }: ScreenProps) {
  return (
    <Section title="Loop events" testId="loop-events">
      <HistoryTable list="events" t={t} target={target} back={() => go("activity")} last={t.lastLoopError}
        label="Loop events"
        columns={["Time", "Kind", "Stock", "Summary", "Detail"]}
        rows={t.loopEvents}
        stock={e => e.symbol}
        kind={e => e.kind}
        kinds={events}
        empty="No loop activity yet."
        cells={e => [
          time(e.at, true),
          <Badge title={e.kind} variant={e.kind === "error" ? "destructive" : "secondary"}>{events[e.kind] ?? e.kind}</Badge>,
          <Mono>{e.symbol ?? "--"}</Mono>, <span title={e.summary}>{activitySummary(e)}</span>, e.detail ?? "",
        ]}
      />
    </Section>
  )
}

const pages = { overview: Overview, plans: Plans, orders: Orders, signals: Signals, risk: Risk, activity: Activity }

// Remounting would lose the filters. Hidden pages can wait for fresh data until they are shown.
const Page = React.memo(function Page({ id, active, ...props }: ScreenProps & { id: keyof typeof pages; active: boolean }) {
  const Content = pages[id]
  return active ? <Content {...props} /> : null
}, (prev, next) => !next.active || (prev.active && prev.t === next.t && prev.target === next.target && prev.engineError === next.engineError && prev.go === next.go))

export function Screens() {
  const { trader, engineError, actions } = usePanel()
  const { view, linkedError, target } = useDestination()
  if (!trader) return <Screen id="loading"><Skeleton className="h-24" /><Skeleton className="h-48" /></Screen>
  return (
    <>
      {(Object.keys(pages) as (keyof typeof pages)[]).map(id => (
        <Screen key={id} id={id} active={view === id}>
          {id === "activity" && linkedError && (
            <div role="alert" title={linkedError.title} className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground [overflow-wrap:anywhere]">
              <strong>Last error{linkedError.symbol && ` · ${linkedError.symbol}`}</strong> · {linkedError.message}
              {linkedError.detail && <p>{linkedError.detail}</p>}
            </div>
          )}
          <Page id={id} active={view === id} target={target} t={trader} go={actions.go} engineError={engineError} />
        </Screen>
      ))}
      {view === "models" && <Models t={trader} />}
      {view === "schedule" && <Schedule t={trader} />}
    </>
  )
}
