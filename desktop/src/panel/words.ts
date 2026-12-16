import type { Direction } from "../../../src/jev/client.ts"
import type { LoopEvent, LoopEventKind } from "../../../src/loop/store.ts"
import type { ExitReason, FillRow, IntentKind, IntentState } from "../../../src/orders/journal.ts"
import type { PlannerMode } from "../../../src/planner/config.ts"
import type { EntryCondition, PlannedStock, PlanTrigger, SessionPlan } from "../../../src/planner/schema.ts"
import type { EventKind } from "../../../src/risk/store.ts"
import { foldText } from "../../../src/fold-text.ts"

export const terms = {
  "Run tick": "Check now",
  "Tick finished.": "Check finished.",
  "Last tick": "Last check",
  "Last reconcile": "Last order sync",
  Reconciliation: "Order sync",
  "Jev news and filing screens": "News and filing checks",
  "Jev news screens": "News checks",
  "Jev chart screens": "Chart checks",
  "Jev escalations": "Urgent re-plans",
  Jev: "Quick checks",
  Lanes: "AI",
  "Planner and Jev": "AI planner and checks",
  "Order journal": "All orders",
  "Order journal, fills and unresolved orders": "All orders, fills and unsettled orders",
  "Five-minute chart and Jev news and chart screens": "Five-minute chart, news and chart checks",
  "Limits, loss state, kill switch and risk gates": "Limits, loss state, HALT switch and risk gates",
  "No order intents recorded yet.": "No orders recorded yet.",
  Unresolved: "Not settled",
  "No unresolved orders.": "No unsettled orders.",
  "No Jev news screens recorded yet.": "No news checks recorded yet.",
  "No Jev chart screens recorded yet.": "No chart checks recorded yet.",
  intents: "orders",
  Conviction: "Confidence",
  Slippage: "Price difference",
  "Code / config": "Built from",
  "Kill switch": "HALT switch",
}

// A buy placed on a signed strategy's signal is attributed `id#trial digest`; the plan's entry condition is then
// context the plan named, not what the order was bought on.
export const signedSignal = (strategyId: string | null) => (strategyId?.includes("#") ? strategyId.split("#")[0] : null)

export const fillKey = (fill: FillRow) => fill.intentId ?? `venue:${fill.positionId}`
export const stockName = (symbol: string | null) => !symbol || symbol === "UNKNOWN" || symbol.startsWith("ID:") ? "Unknown stock" : symbol
export const gateName = (gate: string) => gate === "kill switch" ? terms["Kill switch"] : gate
export const venueName = (venue: string) => venue === "etoro" ? "eToro" : venue
export function pauseReason(reason: string) {
  if (reason.startsWith("kill switch on (")) return "HALT switch on"
  return reason === "flatten on" ? "Flatten on" : reason
}

export const bpsTitle = "Basis points (bps) are hundredths of a percent"
export const builtFromTitle = "Code / config — Git commit hash and risk configuration SHA-256 hash"

export const orderKinds: Record<IntentKind, string> = {
  open: "Buy", close: "Sell", cancel: "Cancel order", edit: "Change stops",
}

export const orderStates: Record<IntentState, string> = {
  saved: "Not answered yet",
  refused: "Refused",
  accepted: "Accepted",
  unknown: "Unknown, check the venue",
  pending: "Waiting",
  partial: "Partly filled",
  filled: "Filled",
  "partial-terminal": "Partly filled, ended",
  "filled-closed": "Filled, since closed",
  rejected: "Rejected",
  cancelled: "Cancelled",
  closed: "Closed",
  "terminal-partial": "Partly closed, needs you",
  done: "Done",
  "operator-resolved": "Released by you",
}

export const planProgress = {
  waiting: { text: "waiting for market data", title: "The planner needs more market data before it can start." },
  writing: { text: "being written now", title: "The planner is writing the plan now." },
}

export const entries: Record<EntryCondition, string> = {
  breakout_above_prior_high: "Above the previous day’s high",
  pullback_to_20_avg: "Back near the 20-day average",
  gap_holding_after_30_minutes: "Opening gain held for 30 minutes",
  none: "No entry",
}

export const exits: Record<ExitReason, string> = {
  flatten: "Flatten",
  "drawdown-halt": "Loss limit reached",
  "news-early-exit": "Sold early on news",
  signal: "Strategy exit signal",
  time: "Strategy holding limit reached",
  "venue-stop-loss": "Stop loss reached",
  "venue-take-profit": "Profit target reached",
  "venue-other": "Closed at the venue",
}

export const events: Record<LoopEventKind, string> = {
  planner: "Plan",
  error: "Error",
  "early-exit": "Early sale",
  "jev-news": "News check",
  "jev-chart": "Chart check",
  blocked: "Order blocked",
  approval: "Approval",
  order: "Order",
  "decision-waits": "Decision waiting",
  flatten: "Flatten",
  "ai-paused": "AI paused",
  "ai-resumed": "AI resumed",
  decision: "Buy decision",
  proposal: "Proposed buy",
  "kill-switch": terms["Kill switch"],
  "dashboard-refused": "Request refused",
  registry: "Strategy list",
}

export const directions: Record<Direction, string> = {
  positive: "Positive", negative: "Negative", mixed: "Mixed", neutral: "Neutral",
}

export const riskKinds: Record<EventKind, string> = {
  approve: "Approved", block: "Blocked", clamp: "Reduced",
}

export const triggers: Record<PlanTrigger, string> = {
  scheduled: "Scheduled", "jev-escalation": "Urgent re-plan", manual: "Manual",
}

export const modes: Record<PlannerMode, string> = {
  "claude-cli": "Claude CLI", "claude-api": "Claude API", providers: "By role", "jev-only": "Quick checks only",
}

export function searchWords(text: string) {
  return foldText(text).match(/[\p{L}\p{N}]+/gu) ?? []
}

export function planText(plan: SessionPlan) {
  return [plan.market, plan.date, plan.mode, modes[plan.mode], plan.trigger, triggers[plan.trigger], plan.marketView, ...plan.noTradeReasons].join(" ")
}

export function stockText(s: PlannedStock) {
  return [s.symbol, s.rating, s.entryCondition, entries[s.entryCondition], s.thesis].join(" ")
}

export function roleName(role: string) {
  const words = role.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("-", " ").toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function known<T extends string>(labels: Record<T, string>, key: string): key is T {
  return Object.hasOwn(labels, key)
}

export const modeName = (mode: string) => known(modes, mode) ? modes[mode] : mode

export const failures = new Map([
  ["Jev news marker failed", "Could not mark news as checked"],
  ["Jev news screen failed", "News check failed"],
  ["Jev filing screen failed", "Filing check failed"],
  ["Jev chart screen failed", "Chart check failed"],
  ["Licensed news screen unavailable", "Licensed news check unavailable"],
  ["Licensed chart screen unavailable", "Licensed chart check unavailable"],
  ["Licensed screening unavailable", "Licensed checks unavailable"],
  ["Reconciliation failed", `${terms.Reconciliation} failed`],
  ["Loop tick failed", "Check failed"],
])

export function activitySummary({ kind, summary }: Pick<LoopEvent, "kind" | "summary">): string {
  if (kind === "ai-resumed" && summary === "Planner and Jev resumed") return `${terms["Planner and Jev"]} resumed`
  if (kind === "ai-paused") {
    const pause = /^Planner and Jev paused: (flatten on|flatten state cannot be read|kill switch on \(.*\)|Real order writes are not armed|drawdown halt|loss state cannot be read|licensed feed planning is not ready)$/.exec(summary)
    if (pause) return `${terms["Planner and Jev"]} paused · ${pauseReason(pause[1])}`
  }
  if (kind === "kill-switch" || kind === "flatten") {
    const control = kind === "kill-switch" ? "Kill switch" : "Flatten"
    if (summary === `${control} turned ON`) return `${events[kind]} turned on`
    if (summary === `${control} turned OFF`) return `${events[kind]} turned off`
  }
  if (kind === "jev-chart") {
    const chart = /^Chart screen entry_match=(\d\.\d{2}), invalidated=(\d\.\d{2})$/.exec(summary)
    if (chart) return `${events[kind]} · Entry match ${chart[1]} · Invalidated ${chart[2]}`
  }
  if (kind === "jev-news") {
    const news = /^Screened (finnhub|news|sec-edgar) \(([a-z]+), mat=(\d\.\d{2}), esc=(\d\.\d{2})\)$/.exec(summary)
    if (news && known(directions, news[2])) return `${news[1] === "sec-edgar" ? "Filing check" : events[kind]} · ${directions[news[2]]} · Material ${news[3]} · Escalate ${news[4]}`
  }
  if (kind === "planner") {
    const plan = /^Planned (UK|US) \(([a-z-]+), ([a-z-]+)(?: fallback from ([a-z-]+))?\)$/.exec(summary)
    if (plan && known(triggers, plan[2]) && known(modes, plan[3]) && (!plan[4] || known(modes, plan[4]))) {
      return `${plan[1]} plan · ${triggers[plan[2]]} · ${modes[plan[3]]}${plan[4] ? ` instead of “${modeName(plan[4])}”` : ""}`
    }
  }
  if (kind === "proposal") {
    const buy = /^Proposed buy (US\$\d+\.\d{2}) @ (\d+(?:\.\d+)?) \(([a-z0-9_]+), conv=(\d\.\d{2})\)$/.exec(summary)
    if (buy && known(entries, buy[3])) return `${events[kind]} ${buy[1]} at ${buy[2]} · ${entries[buy[3]]} · ${terms.Conviction} ${buy[4]}`
  }
  if (kind === "order" || kind === "flatten") {
    const order = kind === "order" ? /^(Order) ([a-z-]+)(?: \([\da-f-]{36}\))?$/.exec(summary)
      : /^(Flatten (?:cancel of order|close of position) \d+): ([a-z-]+)$/.exec(summary)
    if (order && known(orderStates, order[2])) return `${order[1]} · ${orderStates[order[2]]}`
  }
  if (kind === "error") {
    const plan = /^Planner failed for (UK|US) \(([a-z-]+)\)$/.exec(summary)
    if (plan && known(triggers, plan[2])) return `Planner failed for ${plan[1]} · ${triggers[plan[2]]}`
    return failures.get(summary) ?? summary
  }
  return summary
}
