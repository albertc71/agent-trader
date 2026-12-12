// The one-time offer for an installed app whose planner.json still holds the 14:00 London US planning time
// earlier versions shipped. The installer keeps a planner.json already there, so only the person can say
// whether that time is theirs: nothing changes until they answer, and the engine keeps either answer.
import * as React from "react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"

import { request } from "./model"
import { usePanel } from "./panel-state"

// After an update, saved holds the US planning time planner.json now holds, as the engine reports it.
type Stage = { asking: true } | { saved: string } | null

// The offer's banner for the notices line, or null when there is nothing to ask.
export function usePlannerTimeOffer(): React.ReactNode {
  const { trader, ui, set, actions } = usePanel()
  const [stage, setStage] = React.useState<Stage>(null)
  React.useEffect(() => {
    request("trader.planner.time").then(
      (answer) => setStage(answer.offered ? { asking: true } : null),
      (error: unknown) => set({ error: error instanceof Error ? error.message : String(error) }),
    )
  }, [set])
  // The reminder to restart ends only when the running engine reads the saved time, whichever control
  // restarted it; a restart that fails leaves the engine on the old time and the reminder up.
  const running = trader?.plans.times.us
  React.useEffect(() => {
    if (stage && "saved" in stage && running === stage.saved) setStage(null)
  }, [stage, running])

  const answer = async (choice: "update" | "keep") => {
    set({ busy: choice === "update" ? "Update the US plan time" : "Keep the US plan time", error: null, notice: null })
    try {
      const saved = await request("trader.planner.time.answer", { answer: choice })
      setStage(choice === "update" ? { saved: saved.usTime } : null)
      set({
        busy: null,
        notice: choice === "update" ? `Saved ${saved.changed.join(" and ")}. Restart the engine to use it.` : "The US plan keeps 14:00 London time. This is not asked again.",
        error: saved.answerError ? `The answer could not be kept beside planner.json: ${saved.answerError}` : null,
      })
    } catch (error) {
      // planner.json is read again: an answer refused because it no longer holds the old time, as after a hand
      // edit, withdraws the offer, and one refused while it still does leaves the offer to answer again. A read
      // that fails leaves the offer as it was; the engine checks the file again on the next answer.
      const offered = await request("trader.planner.time").then((now) => now.offered, () => null)
      if (offered === false) setStage(null)
      set({ busy: null, error: error instanceof Error ? error.message : String(error) })
    }
  }

  if (stage && "saved" in stage) {
    if (running === stage.saved) return null
    return (
      <Alert key="planner-time" id="planner-time" variant="info">
        <AlertTitle>The US plan starts at {stage.saved} time once the engine restarts</AlertTitle>
        <AlertDescription>
          <Button id="planner-time-restart" size="sm" className="mt-1.5 w-fit" disabled={ui.busy !== null} onClick={() => actions.restart()}>Restart engine</Button>
        </AlertDescription>
      </Alert>
    )
  }
  if (!stage) return null
  return (
    <Alert key="planner-time" id="planner-time" variant="warning">
      <AlertTitle>The US plan starts at 14:00 London time</AlertTitle>
      <AlertDescription>
        <span>
          This app's planner.json still has the US planning time earlier versions shipped. In the weeks when the US and UK
          clocks change on different dates, New York opens at 13:30 London, so that plan starts after the open and US buys
          wait for it. 09:00 New York time is 14:00 London in every other week. The UK plan stays at 07:30 London.
        </span>
        <div className="mt-1.5 flex gap-1.5">
          <Button id="planner-time-update" size="sm" disabled={ui.busy !== null} onClick={() => void answer("update")}>Start it at 09:00 New York time</Button>
          <Button id="planner-time-keep" size="sm" variant="outline" disabled={ui.busy !== null} onClick={() => void answer("keep")}>Keep 14:00 London</Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
