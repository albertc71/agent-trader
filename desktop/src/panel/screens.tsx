// The screens. Every value comes from the engine's getState answer, the chart request, the route
// settings or the schedule file; nothing here is sample data.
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
import { PriceChart } from "./chart"
import { fixed, microsUsd, request, signedUsd, time, usd, type Routes, type TraderState } from "./model"
import { usePanel } from "./panel-state"
import { Schedule } from "./schedule"
import { Cap, DataTable, Metric, Mono, Section } from "./parts"

function Screen({ id, children }: { id: string; children: React.ReactNode }) {
  return <div id={`screen-${id}`} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-[18px] *:shrink-0">{children}</div>
}

const grid = "grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3"

function Overview({ t }: { t: TraderState }) {
  const a = t.account
  const spendUsd = t.spend.dayMicros / 1e6
  return (
    <Screen id="overview">
      <div className={grid}>
        <Metric testId="equity" label="Equity" value={usd(a.equityCents)} sub={`Cash ${usd(a.cashCents)} · day start ${usd(a.dayStartCents)}`} />
        <Metric testId="pnl" label="Day P&L" value={signedUsd(a.pnlCents)} tone={a.pnlCents == null ? undefined : a.pnlCents >= 0 ? "good" : "bad"} sub={`Peak ${usd(a.peakCents)}${a.drawdownHalted ? " · drawdown halt" : a.dayPaused ? " · day paused" : ""}`} />
        <Metric
          testId="spend"
          label="AI spend today"
          value={microsUsd(t.spend.dayMicros)}
          sub={<div className="flex flex-col gap-1.5"><span>of the US${t.spend.capUsd.toFixed(2)} daily cap</span><Progress value={Math.min(100, (spendUsd / t.spend.capUsd) * 100)} aria-label="AI spend against the daily cap" /></div>}
        />
        <Metric testId="positions-count" label="Positions" value={`${a.positions.length} / ${t.limits.maxPositions}`} sub={`Unresolved orders ${t.orders.unresolved.length} · Jev escalations ${t.jev.escalationsToday} / ${t.jev.maxEscalationsPerDay}`} />
      </div>
      <Section title="Open positions" description={`On ${t.engine.venue}${t.engine.recorded ? ", recorded answers" : ""} · as of ${time(a.at, true)}`} testId="positions">
        <DataTable
          label="Open positions"
          columns={["Position", "Stock", "Units", "Open", "Price", "Stop", "Target", "Value"]}
          rows={a.positions}
          empty="No open positions."
          cells={(p) => [<Mono>{p.positionId}</Mono>, <Mono>{p.symbol}</Mono>, p.units ?? "--", p.openRate ?? "--", p.currentPrice ?? "--", p.stopLossRate ?? "--", p.takeProfitRate ?? "--", usd(p.valueCents)]}
        />
      </Section>
      <Section title="Engine" testId="engine">
        <div className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          <span className="text-muted-foreground">Status</span><span>{t.status.running ? "Running" : "Stopped"}{t.status.lastError ? ` · last error: ${t.status.lastError}` : ""}</span>
          <span className="text-muted-foreground">Started</span><span>{time(t.status.startedAt, true)}</span>
          <span className="text-muted-foreground">Last tick</span><span id="last-tick">{time(t.status.lastTickAt, true)}</span>
          <span className="text-muted-foreground">Last reconcile</span><span>{time(t.status.lastReconcileAt, true)}</span>
          <span className="text-muted-foreground">Data folder</span><Mono>{t.engine.dataDir}</Mono>
          <span className="text-muted-foreground">Planner and Jev</span><span>{t.aiPausedFor ? `Paused: ${t.aiPausedFor}` : "Running"}</span>
        </div>
      </Section>
    </Screen>
  )
}

function PlanCard({ label, plan }: { label: string; plan: SessionPlan | null }) {
  return (
    <Section
      title={label}
      testId={`plan-${label.slice(0, 2).toLowerCase()}`}
      description={plan ? plan.marketView : "No plan for today yet."}
      action={plan ? <Badge variant="brand">{plan.mode} · {plan.trigger}</Badge> : undefined}
    >
      {plan ? (
        <div className="flex flex-col gap-2">
          <DataTable
            label={`${label} stocks`}
            columns={["Stock", "Rating", "Conviction", "Entry", "Share", "Thesis"]}
            rows={Object.values(plan.stocks)}
            empty="The plan names no stocks."
            cells={(s) => [<Mono>{s.symbol}</Mono>, s.rating, fixed(s.conviction), <Mono>{s.entryCondition}</Mono>, `${s.positionSharePct}%`, s.thesis]}
          />
          {plan.noTradeReasons.length ? <p className="text-xs text-muted-foreground">No trade: {plan.noTradeReasons.join("; ")}</p> : null}
          <p className="text-xs text-muted-foreground">Generated {time(plan.generatedAt, true)} · {plan.usage.calls} calls · {microsUsd(plan.usage.costMicros)}</p>
        </div>
      ) : null}
    </Section>
  )
}

function Plans({ t }: { t: TraderState }) {
  return (
    <Screen id="plans">
      <Cap>Plans for {t.plans.today}</Cap>
      <PlanCard label="UK session" plan={t.plans.uk} />
      <PlanCard label="US session" plan={t.plans.us} />
    </Screen>
  )
}

function Orders({ t }: { t: TraderState }) {
  const intents = (rows: TraderState["orders"]["recentIntents"], label: string, empty: string) => (
    <DataTable
      label={label}
      columns={["Kind", "Subject", "State", "Order", "Updated", "Detail"]}
      rows={rows}
      empty={empty}
      cells={(i) => [i.kind, <Mono>{i.subject}</Mono>, <Badge variant="secondary">{i.state}</Badge>, <Mono>{i.orderId ?? "--"}</Mono>, time(i.updatedAt, true), i.detail ?? ""]}
    />
  )
  return (
    <Screen id="orders">
      <Tabs defaultValue="journal">
        <TabsList>
          <TabsTrigger value="journal">Journal</TabsTrigger>
          <TabsTrigger value="fills">Fills</TabsTrigger>
          <TabsTrigger value="unresolved">Unresolved ({t.orders.unresolved.length})</TabsTrigger>
        </TabsList>
        <TabsContent value="journal">
          <Section title="Order journal" description="The newest 40 intents">{intents(t.orders.recentIntents, "Order journal", "No order intents recorded yet.")}</Section>
        </TabsContent>
        <TabsContent value="fills">
          <Section title="Fills, slippage and realized P&L" testId="fills">
            <DataTable
              label="Fills"
              columns={["Time", "Kind", "Stock", "Units", "Price", "Slippage", "P&L", "Why", "Code / config"]}
              rows={t.orders.fills}
              empty="No fills recorded yet."
              cells={(f) => [
                time(f.executedAt, true), f.kind, <Mono>{f.symbol ?? "--"}</Mono>, f.units, f.price,
                f.slippageBps == null ? "--" : `${f.slippageBps.toFixed(2)} bps`,
                f.realizedPnlCents == null ? "--" : signedUsd(f.realizedPnlCents),
                f.kind === "open" ? `${f.entryCondition ?? "--"}${f.conviction == null ? "" : ` · conv ${f.conviction.toFixed(2)}`}` : (f.exitReason ?? "--"),
                <Mono>{`${(f.gitHead ?? "--").slice(0, 8)} / ${(f.riskConfigSha256 ?? "--").slice(0, 8)}`}</Mono>,
              ]}
            />
          </Section>
        </TabsContent>
        <TabsContent value="unresolved">
          <Section title="Unresolved orders" description="Orders still waiting for the venue's answer">{intents(t.orders.unresolved, "Unresolved orders", "No unresolved orders.")}</Section>
        </TabsContent>
      </Tabs>
    </Screen>
  )
}

function Signals({ t }: { t: TraderState }) {
  return (
    <Screen id="signals">
      <Section title="Five-minute chart" description="Stored bars with fills and Jev chart screens" testId="chart-section">
        <PriceChart />
      </Section>
      <Section title="Jev news screens" testId="jev-news">
        <DataTable
          label="Jev news screens"
          columns={["Time", "Stock", "Direction", "Material", "Contradicts", "Escalate", "Headline"]}
          rows={t.jev.newsScreens}
          empty="No Jev news screens recorded yet."
          cells={(n) => [time(n.screenedAt, true), <Mono>{n.symbol}</Mono>, n.direction, fixed(n.material), fixed(n.contradicts), fixed(n.escalate), n.headline]}
        />
      </Section>
      <Section title="Jev chart screens" testId="jev-chart">
        <DataTable
          label="Jev chart screens"
          columns={["Time", "Stock", "Entry match", "Invalidated", "Cost"]}
          rows={t.jev.chartScreens}
          empty="No Jev chart screens recorded yet."
          cells={(c) => [time(c.screenedAt, true), <Mono>{c.symbol}</Mono>, fixed(c.entryMatch), fixed(c.invalidated), microsUsd(c.costMicros)]}
        />
      </Section>
    </Screen>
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
        description={`The engine runs in ${running} mode${mode !== running ? `; ${mode} applies after a restart` : ""}.`}
        action={
          <div className="flex gap-1.5">
            <Button id="routes-save" disabled={ui.busy !== null} onClick={() => void save()}><SaveIcon data-icon="inline-start" />Save</Button>
            <Button id="engine-restart" variant={saved?.length ? "default" : "outline"} disabled={ui.busy !== null} onClick={actions.restart}><RotateCcwIcon data-icon="inline-start" />Restart engine</Button>
          </div>
        }
      >
        <div className="flex items-center gap-2">
          <label htmlFor="planner-mode" className="text-xs text-muted-foreground">Planner mode</label>
          <NativeSelect id="planner-mode" size="sm" value={mode} onChange={(event) => setMode(event.target.value)}>
            {routes.modes.map((m) => <NativeSelectOption key={m} value={m}>{m}</NativeSelectOption>)}
          </NativeSelect>
        </div>
      </Section>
      <Section title="Role routes" description="config/llm.json, used in providers mode. Risk limits and the AI spend cap are not editable here." testId="routes">
        <div className="flex flex-col gap-2">
          {Object.entries(roles).map(([role, r]) => (
            <div key={role} data-role={role} className="grid grid-cols-[150px_minmax(0,170px)_minmax(0,1fr)_minmax(0,110px)] items-center gap-2 max-[1000px]:grid-cols-[150px_minmax(0,130px)_minmax(0,1fr)_minmax(0,90px)]">
              <span title={role} className="truncate font-mono text-xs">{role}</span>
              <NativeSelect size="sm" aria-label={`${role} provider`} className="w-full" value={r.provider} onChange={(event) => edit(role, { provider: event.target.value })}>
                {routes.providers.map((p) => <NativeSelectOption key={p} value={p}>{p}</NativeSelectOption>)}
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

function Risk({ t }: { t: TraderState }) {
  const l = t.limits
  const rows: Array<[string, string]> = [
    ["Per stock / gross / positions", `${l.perStockPct}% / ${l.grossPct}% / ${l.maxPositions}`],
    ["Day pause / halve / halt", `${t.real ? usd(t.real.limits.dayLossPauseCents) : `${l.dayLossPausePct}%`} / ${l.drawdownHalvePct}% / ${l.drawdownHaltPct}%`],
    ["Stop / target / leverage", `${l.stopLossPct}% / ${l.takeProfitPct}% / ${l.leverage}x`],
    ["Orders a day / AI cap", `${l.maxOrdersPerDay} / US$${l.aiDailySpendCapUsd}`],
    ["Quote age / limit band", `${l.quoteMaxAgeSeconds} s / ${l.limitBandPct}%`],
  ]
  return (
    <Screen id="risk">
      <div className={grid}>
        <Section title="Kill switch" testId="kill-switch">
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
        <div className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          {rows.map(([name, value]) => <React.Fragment key={name}><span className="text-muted-foreground">{name}</span><Mono>{value}</Mono></React.Fragment>)}
        </div>
      </Section>
      <Section title="Risk gates" description="Proposed, clamped and blocked orders" testId="risk-events">
        <DataTable
          label="Risk gates"
          columns={["Time", "Kind", "Stock", "Gate", "Before", "After", "Limit"]}
          rows={t.orders.riskEvents}
          empty="No proposed, clamped or blocked orders yet."
          cells={(e) => [time(e.at, true), e.kind, <Mono>{e.symbol}</Mono>, e.gateName, usd(e.beforeCents), usd(e.afterCents), e.limit]}
        />
      </Section>
    </Screen>
  )
}

function Activity({ t }: { t: TraderState }) {
  return (
    <Screen id="activity">
      <Section title="Loop events" description="The newest 40" testId="loop-events">
        <DataTable
          label="Loop events"
          columns={["Time", "Kind", "Stock", "Summary", "Detail"]}
          rows={t.loopEvents}
          empty="No loop activity yet."
          cells={(e) => [time(e.at, true), <Badge variant="secondary">{e.kind}</Badge>, <Mono>{e.symbol ?? "--"}</Mono>, e.summary, e.detail ?? ""]}
        />
      </Section>
    </Screen>
  )
}

export function Screens() {
  const { trader, ui } = usePanel()
  if (!trader) return <Screen id="loading"><Skeleton className="h-24" /><Skeleton className="h-48" /></Screen>
  switch (ui.view) {
    case "overview": return <Overview t={trader} />
    case "plans": return <Plans t={trader} />
    case "orders": return <Orders t={trader} />
    case "signals": return <Signals t={trader} />
    case "models": return <Models t={trader} />
    case "schedule": return <Schedule t={trader} />
    case "risk": return <Risk t={trader} />
    case "activity": return <Activity t={trader} />
  }
}
