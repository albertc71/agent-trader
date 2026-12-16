import { time, type HistoryRows, type SearchKind, type SearchQuery, type SearchResults } from "./model.ts"
import type { Target } from "./panel-state"
import { activitySummary, entries, events, exits, fillKey, gateName, modes, orderKinds, orderStates, planText, riskKinds, searchWords, signedSignal, stockName, stockText, triggers } from "./words.ts"

export const groups: Record<SearchKind, string> = {
  positions: "Positions", plans: "Plans", orders: "Orders", fills: "Fills", risk: "Risk gates", events: "Events",
}

function rowKey(row: HistoryRows[SearchKind][number]) {
  return "seq" in row ? row.seq : "intentId" in row ? fillKey(row) : "id" in row ? row.id : row.positionId
}

// Reads the first page and every group More has grown, and starts over if a stored list changed
// between those reads, so no row on screen is from an older state than another.
export async function readResults(query: string, shown: Partial<Record<SearchKind, number>>, read: (input: SearchQuery) => Promise<SearchResults>) {
  for (;;) {
    const answer = await read({ query })
    let moved = false
    for (const [kind, count] of Object.entries(shown) as [SearchKind, number][]) {
      let last = answer[kind]
      const rows: HistoryRows[SearchKind][number][] = [...last.rows]
      while (!moved && last.more && rows.length < count) {
        const next = await read({ query, kind, after: rowKey(rows.at(-1)!), limit: Math.min(100, count - rows.length) })
        // An index removed or rebuilt between two reads leaves the stored rows' revision as it was.
        moved = next.revision !== answer.revision || next.reading !== answer.reading
        last = next[kind]
        rows.push(...last.rows)
      }
      Object.assign(answer, { [kind]: { rows, more: last.more } })
    }
    if (!moved) return answer
  }
}

export function searchResults(answer: SearchResults, query: string) {
  type Match = Omit<Target, "visit">
  const results: { target: Match; title: string; subtitle: string; hint: string }[] = []
  function add(target: Match, title: string, subtitle: string, hint: string) {
    results.push({ target, title, subtitle, hint })
  }
  for (const p of answer.positions.rows) {
    const units = p.units === null ? "" : ` · ${p.units} units`
    add({ kind: "positions", key: p.positionId }, stockName(p.symbol), `Position ${p.positionId}${units}`, p.instrument ?? `position:${p.positionId}`)
  }
  const words: string[] = searchWords(query)
  for (const { seq, plan } of answer.plans.rows) {
    const shared = searchWords(planText(plan))
    const required = words.filter(word => !shared.some(w => w.startsWith(word)))
    const stocks = Object.values(plan.stocks)
    const exact = stocks.find(s => searchWords(s.symbol).every(word => words.includes(word)))
    const stock = exact ?? (required.length ? stocks.find(s => {
      const fields = searchWords(stockText(s))
      return required.every(word => fields.some(w => w.startsWith(word)))
    }) : undefined)
    const title = `${plan.market.toUpperCase()} · ${plan.date} · ${stock ? `${stock.symbol} · ${stock.rating}` : modes[plan.mode]}`
    const detail = stock ? `${entries[stock.entryCondition]} · ${stock.thesis}` : plan.marketView
    add({ kind: "plans", key: seq, symbol: stock?.symbol }, title, `${time(plan.generatedAt)} · ${triggers[plan.trigger]} · ${detail}`,
      [plan.mode, plan.trigger, stock?.entryCondition, plan.marketView].join(" · "))
  }
  for (const i of answer.orders.rows) {
    add({ kind: "orders", key: i.id }, `${stockName(i.symbol)} · ${orderKinds[i.kind]} · ${orderStates[i.state]}`,
      [time(i.updatedAt, true), i.orderId && `Order ${i.orderId}`, i.detail].filter(Boolean).join(" · "), `${i.kind} · ${i.state} · ${i.subject}`)
  }
  for (const f of answer.fills.rows) {
    const signal = signedSignal(f.strategyId)
    const reason = signal !== null && f.kind === "open" ? `Signal ${signal}` : f.entryCondition ? entries[f.entryCondition as keyof typeof entries] : exits[f.exitReason as keyof typeof exits]
    add({ kind: "fills", key: fillKey(f) }, `${stockName(f.symbol)} · ${orderKinds[f.kind]} · ${f.units} at ${f.price}`,
      [time(f.executedAt, true), f.orderId && `Order ${f.orderId}`, `Position ${f.positionId}`, reason].filter(Boolean).join(" · "),
      [f.kind, f.instrument, f.entryCondition, f.exitReason, f.strategyId].filter(Boolean).join(" · "))
  }
  for (const e of answer.risk.rows) {
    add({ kind: "risk", key: e.seq }, `${e.symbol} · ${riskKinds[e.kind]} · ${gateName(e.gateName)}`,
      [time(e.at, true), e.limit, e.detail].filter(Boolean).join(" · "), `${e.kind} · ${e.gateName}`)
  }
  for (const e of answer.events.rows) {
    add({ kind: "events", key: e.seq }, [e.symbol, events[e.kind] ?? e.kind].filter(Boolean).join(" · "),
      [time(e.at, true), activitySummary(e), e.detail].filter(Boolean).join(" · "), `${e.kind} · ${e.summary}`)
  }
  return results
}
