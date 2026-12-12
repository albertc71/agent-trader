// The Schedule screen: when the engine decides buys. The person picks a preset or writes a cron
// schedule; the engine checks every draft with the same check it runs when it starts and saves only
// one that passes. A saved schedule applies when the engine restarts.
import * as React from "react"

import { RotateCcwIcon, SaveIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"

import type { DecisionSchedule, ScheduleReview } from "../../../src/schedule/config.ts"
import { request, type ScheduleFile, type TraderState } from "./model"
import { usePanel } from "./panel-state"
import { DataTable, Mono, Section, Term } from "./parts"
import { venueName } from "./words"

const ZONES: Array<[string, string]> = [
  ["market", "Each market's own time"],
  ["Europe/London", "London time"],
  ["America/New_York", "New York time"],
]
const CUSTOM = "custom"

const sameSchedule = (a: DecisionSchedule | null, b: DecisionSchedule | null) => JSON.stringify(a) === JSON.stringify(b)

// A run's moment in London and New York time, the two markets' own clocks.
function runTime(iso: string): string {
  const date = new Date(iso)
  const day = date.toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short" })
  const clock = (zone: string) => date.toLocaleTimeString("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit" })
  return `${day} ${clock("Europe/London")} London · ${clock("America/New_York")} New York`
}

export function Schedule({ t }: { t: TraderState }) {
  const { ui, set, actions } = usePanel()
  const [file, setFile] = React.useState<ScheduleFile | null>(null)
  const [draft, setDraft] = React.useState<DecisionSchedule | null>(null)
  const [review, setReview] = React.useState<ScheduleReview | null>(null)
  const [saved, setSaved] = React.useState(false)

  const load = React.useCallback((answer: ScheduleFile) => {
    setFile(answer)
    setDraft(answer.schedule ?? answer.presets[0].schedule)
    setReview(answer.review)
  }, [])
  React.useEffect(() => {
    request("trader.schedule").then(load, (error: unknown) => set({ error: error instanceof Error ? error.message : String(error) }))
  }, [load, set])

  // Each draft is checked by the engine a moment after the last keystroke; a newer draft's answer wins.
  React.useEffect(() => {
    if (!draft) return
    let current = true
    const timer = setTimeout(() => {
      request("trader.schedule.check", draft).then((answer) => { if (current) setReview(answer) }, (error: unknown) => {
        if (current) setReview({ errors: [error instanceof Error ? error.message : String(error)], warnings: [], reading: "", nextRuns: [], mostPerDay: 0 })
      })
    }, 250)
    return () => { current = false; clearTimeout(timer) }
  }, [draft])

  if (!file || !draft) return <div id="screen-schedule" className="p-[18px]"><Skeleton className="h-40" /></div>
  const preset = file.presets.find((p) => sameSchedule(p.schedule, draft))?.id ?? CUSTOM
  const cron = draft.mode === "cron" ? draft : null
  const pickPreset = (id: string) => {
    const chosen = file.presets.find((p) => p.id === id)
    if (chosen) setDraft(chosen.schedule)
    else if (!cron) setDraft({ mode: "cron", cron: "0 11,15 * * 1-5", timeZone: "market" })
  }
  const blocked = !review || review.errors.length > 0
  const save = async () => {
    set({ busy: "Save schedule", error: null, notice: null })
    try {
      const answer = await request("trader.schedule.save", draft)
      load(answer)
      setSaved(true)
      set({ busy: null, notice: `Saved ${answer.file}. Restart the engine to use it.` })
    } catch (error) {
      set({ busy: null, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const unsavedFile = file.schedule !== null && !sameSchedule(file.schedule, t.schedule.config)
  return (
    <div id="screen-schedule" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-[18px] *:shrink-0">
      <Section
        title="Decision schedule"
        testId="schedule-edit"
        description={<>The engine decides buys: <span data-testid="schedule-running">{t.schedule.reading}</span>.{unsavedFile ? " The saved schedule applies after a restart." : ""}</>}
        action={
          <div className="flex gap-1.5">
            <Button id="schedule-save" disabled={ui.busy !== null || blocked} onClick={() => void save()}><SaveIcon data-icon="inline-start" />Save</Button>
            <Button id="schedule-restart" variant={saved ? "default" : "outline"} disabled={ui.busy !== null} onClick={actions.restart}><RotateCcwIcon data-icon="inline-start" />Restart engine</Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          {file.error ? <Alert variant="destructive"><AlertDescription>The saved {file.file} cannot be used: {file.error}</AlertDescription></Alert> : null}
          <div className="grid grid-cols-[120px_minmax(0,1fr)] items-center gap-2">
            <label htmlFor="schedule-preset" className="text-xs text-muted-foreground">Preset</label>
            <NativeSelect id="schedule-preset" size="sm" value={preset} onChange={(event) => pickPreset(event.target.value)}>
              {file.presets.map((p) => <NativeSelectOption key={p.id} value={p.id}>{p.label}</NativeSelectOption>)}
              <NativeSelectOption value={CUSTOM}>Custom cron schedule</NativeSelectOption>
            </NativeSelect>
            <label htmlFor="schedule-cron" className="text-xs text-muted-foreground">Cron schedule</label>
            <Input id="schedule-cron" className="h-7 font-mono" disabled={!cron} spellCheck={false} placeholder="minute hour day-of-month month day-of-week"
              value={cron?.cron ?? ""} onChange={(event) => cron && setDraft({ ...cron, cron: event.target.value })} />
            <label htmlFor="schedule-zone" className="text-xs text-muted-foreground">Time zone</label>
            <NativeSelect id="schedule-zone" size="sm" disabled={!cron} value={cron?.timeZone ?? "market"} onChange={(event) => cron && setDraft({ ...cron, timeZone: event.target.value })}>
              {ZONES.map(([zone, label]) => <NativeSelectOption key={zone} value={zone}>{label}</NativeSelectOption>)}
              {cron && !ZONES.some(([zone]) => zone === cron.timeZone) ? <NativeSelectOption value={cron.timeZone}>{cron.timeZone}</NativeSelectOption> : null}
            </NativeSelect>
          </div>
          <p data-testid="schedule-reading" className="text-sm">{review?.reading || "--"}</p>
          {review?.errors.map((error) => <Alert key={error} variant="destructive" data-testid="schedule-error"><AlertDescription>{error}</AlertDescription></Alert>)}
          {review?.warnings.map((warning) => <Alert key={warning} data-testid="schedule-warning"><AlertDescription>{warning}</AlertDescription></Alert>)}
          <p className="text-xs text-muted-foreground">
            Five fields: minute, hour, day of month, month, day of week, such as <Mono>0 11,15 * * 1-5</Mono> for 11:00 and 15:00 on weekdays.
            A schedule that fires twice within an hour is refused.
          </p>
        </div>
      </Section>
      <Section title="Next runs" testId="schedule-next" description="The next times this schedule decides a market, on the closed 5-minute candle that ends then.">
        <DataTable
          label="Next runs"
          columns={["When", "Markets"]}
          rows={review?.nextRuns ?? []}
          empty={draft.mode === "every-check" ? "Every 30-second check decides while a market is open." : "No run in the coming year."}
          cells={(run) => [runTime(run.at), run.markets.map((m) => (m === "UK" ? "London" : "US")).join(" and ")]}
        />
      </Section>
      <Section title="On every 30-second check, whatever the schedule" testId="schedule-always">
        <ul className="list-disc pl-5 text-xs leading-6">
          <li><Term name="Reconciliation" /> with {venueName(t.engine.venue)}, the <Term name="Kill switch" />, Flatten and the drawdown halt.</li>
          <li><Term name="Jev news and filing screens" />, early exits on contradicting news, and {venueName(t.engine.venue)}'s own stop and target on each position.</li>
          <li>Brakes on every order: one order per stock an hour, no buy within 4 hours of a close, no buys for the rest of a day with three stop-loss exits, and no own close within 60 minutes of the open.</li>
        </ul>
      </Section>
    </div>
  )
}
