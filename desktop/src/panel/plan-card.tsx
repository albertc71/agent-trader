import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { SessionPlan } from "../../../src/planner/schema.ts"
import type { LivePlanReview } from "../../../src/real/session-plan.ts"
import { fixed, microsUsd, time } from "./model"
import { DataTable, Mono, Section } from "./parts"
import { entries, modes, triggers } from "./words"

export function PlanCard({ label, plan, symbol, review, approve, busy }: { label: string; plan: SessionPlan | null; symbol?: string; review?: LivePlanReview | null; approve?: (market: SessionPlan["market"], id: string) => void; busy?: boolean }) {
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
          {review.status === "pending" && approve && <Button variant="outline" size="sm" disabled={busy}
            onClick={() => approve(plan.market, review.id)}>Approve {plan.market.toUpperCase()} session plan</Button>}
        </div>}
        {plan && <p className="text-xs text-muted-foreground">Generated {time(plan.generatedAt, true)} · {plan.usage.calls} calls · {microsUsd(plan.usage.costMicros)}</p>}
      </div>
    </Section>
  )
}

