// The frame around the screens follows Packdeck's shell, with an Engine and AI footer in the sidebar,
// controls in the top bar and a line for notices.
import * as React from "react"

import {
  ActivityIcon,
  BotIcon,
  CalendarClockIcon,
  CandlestickChartIcon,
  ClipboardListIcon,
  CommandIcon,
  LayoutDashboardIcon,
  OctagonXIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldIcon,
  TrendingDownIcon,
} from "@/components/icons"
import { TraderBrand } from "@/components/trader-brand"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

import { displayStatus, stopped, time, type View } from "./model"
import { usePanel, useView } from "./panel-state"
import { Cap, Term } from "./parts"
import { modes, pauseReason, terms, venueName } from "./words"
import { usePlannerTimeOffer } from "./planner-time"

function description(original: keyof typeof terms): [string, string] {
  return [terms[original], original]
}

export const SCREENS: Array<[View, string, React.ComponentType, string, string?]> = [
  ["overview", "Overview", LayoutDashboardIcon, "Account, positions and controls"],
  ["plans", "Plans", ClipboardListIcon, "Today's UK and US session plans"],
  ["orders", "Orders", ActivityIcon, ...description("Order journal, fills and unresolved orders")],
  ["signals", "Signals", CandlestickChartIcon, ...description("Five-minute chart and Jev news and chart screens")],
  ["models", "Models", BotIcon, "Planner mode and each role's route"],
  ["schedule", "Schedule", CalendarClockIcon, "When buys are decided"],
  ["risk", "Risk", ShieldIcon, ...description("Limits, loss state, kill switch and risk gates")],
  ["activity", "Activity", RefreshCwIcon, "Loop events"],
]

function Dot({ tone }: { tone: "ok" | "warn" | "off" }) {
  return <i className={`size-[7px] shrink-0 rounded-full ${tone === "ok" ? "bg-success" : tone === "warn" ? "bg-warning" : "bg-muted-foreground/40"}`} />
}

function FooterRow({ tone, name, value, title }: { tone: "ok" | "warn" | "off"; name: string; value: string; title?: string }) {
  return (
    <div title={title ?? `${name}: ${value}`} className="flex flex-wrap items-center gap-x-[7px] px-1.5 text-xs group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
      <Dot tone={tone} />
      <span className="whitespace-nowrap group-data-[collapsible=icon]:hidden">{name}</span>
      <span className="ml-auto truncate font-mono text-[11px] text-muted-foreground group-data-[collapsible=icon]:hidden">{value}</span>
    </div>
  )
}

const NavItem = React.memo(function NavItem({ screen, active, go }: { screen: typeof SCREENS[number]; active: boolean; go: (view: View) => void }) {
  const [id, name, Icon] = screen
  return (
    <SidebarMenuItem>
      <SidebarMenuButton aria-label={name} isActive={active} aria-current={active ? "page" : undefined} tooltip={name} onClick={() => go(id)}>
        <Icon />
        <span>{name}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
})

function Navigation({ go }: { go: (view: View) => void }) {
  const view = useView()
  return <SidebarMenu>{SCREENS.map(screen => <NavItem key={screen[0]} screen={screen} active={view === screen[0]} go={go} />)}</SidebarMenu>
}

export function PanelSidebar() {
  const { trader, engineError, actions } = usePanel()
  const s = trader?.status
  const status = displayStatus(trader, engineError)
  const unavailable = status === "Stopped" || status === "Not answering"
  return (
    <Sidebar role="complementary">
      <SidebarHeader>
        <TraderBrand status={status} className={engineError !== null ? "h-auto flex-wrap" : undefined} />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <nav id="nav" aria-label="agent-trader screens">
            <Navigation go={actions.go} />
          </nav>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter id="engine-footer" className="gap-1.5 border-t border-sidebar-border">
        <Cap className="px-1.5 group-data-[collapsible=icon]:hidden">Engine</Cap>
        {trader ? (
          <>
            <FooterRow tone={unavailable ? "warn" : "ok"} name={`${trader.engine.recorded ? "Recorded" : venueName(trader.engine.venue)} ${trader.engine.environment === "real" ? (trader.engine.realOrdersArmed ? "Real" : "Real, orders held") : "Demo"}`} value={unavailable ? status : `pid ${trader.engine.pid}`} title={`Data folder ${trader.engine.dataDir}; lock ${trader.engine.lockPath}${trader.engine.approvalsUrl ? `; approve the first orders at ${trader.engine.approvalsUrl}` : ""}`} />
            {trader.engine.approvalsUrl && trader.real && trader.real.approvals.length > 0 && <FooterRow tone="warn" name="Approvals" value={`${trader.real.approvals.length} waiting at ${trader.engine.approvalsUrl}`} />}
            <FooterRow tone="off" name={terms["Last tick"]} title="Last tick" value={time(s!.lastTickAt)} />
          </>
        ) : (
          <FooterRow tone="warn" name="Engine" value={status ?? "starting"} title={engineError ?? undefined} />
        )}
        <Cap className="mt-1 px-1.5 group-data-[collapsible=icon]:hidden"><Term name="Lanes" /></Cap>
        {trader ? (
          <>
            <FooterRow tone={trader.aiPausedFor ? "warn" : "ok"} name="Planner" value={modes[s!.plannerMode]} title={trader.aiPausedFor ? `${s!.plannerMode} · Paused: ${pauseReason(trader.aiPausedFor)}` : s!.plannerMode} />
            <FooterRow tone={!s!.jevConfigured ? "off" : trader.aiPausedFor ? "warn" : "ok"} name={terms.Jev} title="Jev" value={s!.jevConfigured ? (trader.aiPausedFor ? "paused" : "on") : "not set up"} />
          </>
        ) : null}
      </SidebarFooter>
    </Sidebar>
  )
}

function Heading() {
  const view = useView()
  const [, title, , sub, hint] = SCREENS.find(([id]) => id === view)!
  return (
    <>
      <h1 className="shrink-0 text-lg font-semibold tracking-tight">{title}</h1>
      <span title={hint} className="sub min-w-0 text-xs text-muted-foreground max-[1100px]:hidden">{sub}</span>
    </>
  )
}

// HALT, Flatten, Resume and Check now sit in the top bar on every screen, so stopping is always one click.
export function TopBar() {
  const { trader, ui, set, actions } = usePanel()
  const halted = trader?.killSwitch.on ?? false
  const isStopped = trader ? stopped(trader) : false
  const busy = ui.busy !== null
  return (
    <header id="top" className="flex min-w-0 items-center gap-2 px-[18px] pt-3.5 pb-2.5">
      <Heading />
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button variant="outline" size="sm" aria-label="Open command palette" onClick={() => set({ paletteOpen: true })} className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground">
          <CommandIcon className="size-3.5" />
          <span className="max-[900px]:hidden">Command</span>
          <Kbd className="max-[900px]:hidden">Ctrl+K</Kbd>
        </Button>
        <Button id="tick" title="Run tick" variant="outline" disabled={!trader || busy} onClick={actions.tick}>
          <PlayIcon data-icon="inline-start" />{terms["Run tick"]}
        </Button>
        {isStopped ? (
          <Button id="resume" variant="outline" disabled={!trader || busy} onClick={() => set({ resumeOpen: true, error: null })}>
            Resume
          </Button>
        ) : null}
        <Button id="flatten" variant="outline" disabled={!trader || busy || halted || trader.flatten.on} title={halted ? "Off while HALT is on" : undefined} onClick={() => set({ flattenOpen: true, error: null })}>
          <TrendingDownIcon data-icon="inline-start" />Flatten
        </Button>
        <Button id="halt" variant="destructive" disabled={!trader || halted} onClick={actions.halt}>
          <OctagonXIcon data-icon="inline-start" />{halted ? "HALT is on" : "HALT"}
        </Button>
      </div>
    </header>
  )
}

export function Notices() {
  const { trader, engineError, ui, set, actions } = usePanel()
  const plannerTime = usePlannerTimeOffer()
  const lines: React.ReactNode[] = []
  if (engineError !== null) {
    lines.push(
      <Alert key="engine" variant="destructive" id="engine-error">
        <AlertTitle>The engine is not answering</AlertTitle>
        <AlertDescription className="flex flex-col gap-1.5">
          {trader && <span>Showing the last known values.</span>}
          <span>{engineError}</span>
          <Button size="sm" variant="outline" className="w-fit" disabled={ui.busy !== null} onClick={actions.restart}>Restart engine</Button>
        </AlertDescription>
      </Alert>,
    )
  }
  if (trader?.killSwitch.on) {
    lines.push(
      <Alert key="halt" id="halt-banner" className="border-warning-border bg-warning-soft">
        <AlertTitle>HALT is on</AlertTitle>
        <AlertDescription>{trader.killSwitch.reasons.join("; ")}</AlertDescription>
      </Alert>,
    )
  }
  if (trader?.flatten.on) {
    lines.push(
      <Alert key="flatten" id="flatten-banner" className="border-warning-border bg-warning-soft">
        <AlertTitle>Flatten is on</AlertTitle>
        <AlertDescription>Set by {trader.flatten.by} at {time(trader.flatten.at, true)}: buys are blocked, resting orders cancelled and positions closed.</AlertDescription>
      </Alert>,
    )
  }
  if (plannerTime) lines.push(plannerTime)
  if (ui.error) lines.push(<p key="error" id="error" role="alert" className="error rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground">{ui.error}</p>)
  if (ui.notice) lines.push(<p key="notice" title={ui.notice === terms["Tick finished."] ? "Tick finished." : undefined} id="notice" role="status" className="rounded-lg bg-brand-soft px-3 py-2 text-xs text-brand-foreground">{ui.notice}</p>)
  if (ui.busy) lines.push(<Badge key="busy" title={ui.busy === terms["Run tick"] ? "Run tick" : undefined} variant="secondary" className="w-fit">{ui.busy}…</Badge>)
  if (!lines.length) return null
  return (
    <div id="messages" className="flex flex-col gap-2 px-[18px] pb-2.5" onClick={() => (ui.notice ? set({ notice: null }) : undefined)}>
      {lines}
    </div>
  )
}
