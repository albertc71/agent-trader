// What the panel knows about the engine: its request names, the shapes they answer, and formatting.
import type { DashboardState, History } from "../../../src/loop/service.ts"
import type { RouteSettings } from "../../../src/loop/route-settings.ts"
import type { DecisionSchedule, Preset, ScheduleReview } from "../../../src/schedule/config.ts"
import { WATCHLIST } from "../../../src/watchlist.ts"

declare global {
  interface Window {
    traderRequest(name: string, input?: unknown): Promise<unknown>
  }
}

export type EngineInfo = {
  pid: number
  environment: "demo" | "real"
  approvalsUrl: string | null
  realOrdersArmed: boolean
  dataDir: string
  lockPath: string
  venue: string
  recorded: boolean
  startedAt: string | null
  haltFile: boolean
}

export type TraderState = DashboardState & { engine: EngineInfo }
export type Routes = RouteSettings & { changed?: string[] }
// The schedule file as saved; error says why it cannot be read or would be refused.
export type ScheduleFile = { file: string; presets: Preset[]; schedule: DecisionSchedule | null; error: string | null; review: ScheduleReview | null }
export type ChartData = {
  symbol: string
  bars: Array<{ time: string; open: number; high: number; low: number; close: number }>
  fills: Array<{ kind: "open" | "close"; price: number; executedAt: string }>
  jev: Array<{ screenedAt: string; entryMatch: number; invalidated: number }>
}

export type View = "overview" | "plans" | "orders" | "signals" | "models" | "schedule" | "risk" | "activity"

export const SYMBOLS = WATCHLIST.map((stock) => stock.symbol)

export type HistoryRows = { [K in keyof DashboardState["older"] | "plans" | "positions"]: ReturnType<History[K]> }
export type SearchKind = Exclude<keyof HistoryRows, "news" | "charts">
export type List = Exclude<keyof HistoryRows, "positions">
export type Page<K extends keyof HistoryRows> = { rows: HistoryRows[K]; more: boolean; revision?: number }
export type SearchQuery = { query: string; kind?: SearchKind; limit?: number; after?: string | number }
type ListCursor = number | Pick<HistoryRows["orders"][number], "updatedAt" | "createdAt" | "id">
  | Pick<HistoryRows["fills"][number], "executedAt" | "intentId" | "positionId">
export function listCursor(row: HistoryRows[keyof DashboardState["older"]][number]): ListCursor {
  if ("updatedAt" in row) return { updatedAt: row.updatedAt, createdAt: row.createdAt, id: row.id }
  if ("intentId" in row) return { executedAt: row.executedAt, intentId: row.intentId, positionId: row.positionId }
  return "seq" in row ? row.seq : row.id
}
export type ListQuery<K extends List = List> = {
  list: K
  limit: number
  from?: K extends "orders" | "fills" ? string : number
  after?: ListCursor
}
export type Changes = { changes: keyof DashboardState["older"]; since: number }
export type ChangedKeys = ReturnType<History["changes"]>
export type SearchResults = { reading: boolean; revision: string } & { [K in SearchKind]: Page<K> }

type Requests = {
  "trader.search": [SearchQuery | ListQuery | Changes, SearchResults | Page<List> | ChangedKeys]
  "trader.state": [undefined, TraderState]
  "trader.start": [undefined, TraderState]
  "trader.halt": [undefined, TraderState]
  "trader.resume": [{ confirm: string }, TraderState]
  "trader.flatten": [undefined, TraderState]
  "trader.tick": [undefined, TraderState]
  "trader.restart": [undefined, TraderState]
  "trader.config": [undefined, Routes]
  "trader.routes.save": [{ mode: string; roles: Record<string, { provider: string; model: string; effort: string }> }, Routes]
  "trader.chart": [{ symbol: string }, ChartData]
  "trader.plan.approve": [{ market: "uk" | "us"; id: string }, TraderState]
  "trader.planner.time": [undefined, { offered: boolean }]
  "trader.planner.time.answer": [{ answer: "update" | "keep" }, { changed: string[]; usTime: string; answerError: string | null }]
  "trader.schedule": [undefined, ScheduleFile]
  "trader.schedule.check": [DecisionSchedule, ScheduleReview]
  "trader.schedule.save": [DecisionSchedule, ScheduleFile]
}

export function request(name: "trader.search", input: Changes): Promise<ChangedKeys>
export function request(name: "trader.search", input: SearchQuery): Promise<SearchResults>
export function request<K extends List>(name: "trader.search", input: ListQuery<K>): Promise<Page<K>>
export function request<N extends Exclude<keyof Requests, "trader.search">>(name: N, input?: Requests[N][0]): Promise<Requests[N][1]>
export function request(name: keyof Requests, input?: unknown) {
  return window.traderRequest(name, input)
}

export async function listChanges(changes: Changes["changes"], since: number, revision: number): Promise<ChangedKeys> {
  if (since < 0) return null
  return since === revision ? [] : request("trader.search", { changes, since })
}

const dollars = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export const usd = (cents: number | null | undefined) =>
  cents == null ? "--" : `${cents < 0 ? "-" : ""}US$${dollars.format(Math.abs(cents) / 100)}`

export const signedUsd = (cents: number | null | undefined) => (cents == null ? "--" : `${cents > 0 ? "+" : ""}${usd(cents)}`)

export const microsUsd = (micros: number) => `US$${(micros / 1e6).toFixed(4)}`

// Times show in London time, which the loss day and each plan's date are kept in.
const clock = { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", second: "2-digit" } as const
const timeOnly = new Intl.DateTimeFormat("en-GB", clock)
const dated = new Intl.DateTimeFormat("en-GB", { ...clock, day: "numeric", month: "short" })
const planDate = new Intl.DateTimeFormat("en-GB", { timeZone: clock.timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })

export const planTime = (iso: string) => planDate.format(new Date(iso)).replaceAll(",", "")

export function time(iso: string | null | undefined, withDate = false): string {
  if (!iso) return "--"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return (withDate ? dated : timeOnly).format(date)
}

export const fixed = (n: number | null | undefined, digits = 2) => (n == null ? "--" : n.toFixed(digits))

export function engineStatus(state: DashboardState | null, engineError: string | null) {
  if (engineError !== null) return "Not answering"
  if (!state) return null
  return state.status.running ? "Running" : "Stopped"
}

export function displayStatus(state: DashboardState | null, engineError: string | null) {
  const status = engineStatus(state, engineError)
  if (!state || status !== "Running") return status
  if (state.killSwitch.on) return "HALT on"
  if (state.flatten.on) return "Flatten on"
  return (state.markets.uk || state.markets.us) && !state.aiPausedFor && !state.account.dayPaused ? "Trading" : "Watching"
}

// Closed markets and a failed refresh alone never call for Resume.
export const stopped = (state: TraderState) => state.killSwitch.on || state.flatten.on || !state.flatten.readable
