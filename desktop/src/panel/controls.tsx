// The two confirmations: Flatten asks once; Resume needs RESUME typed, since turning trading back on
// stays more deliberate than stopping it.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

import { usePanel } from "./panel-state"

export function FlattenDialog() {
  const { trader, ui, set, actions } = usePanel()
  if (!ui.flattenOpen || !trader) return null
  const positions = trader.account.cashCents === null ? null : trader.account.positions.length
  const close = () => set({ flattenOpen: false })
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent aria-label="Flatten" id="flatten-dialog">
        <DialogHeader>
          <DialogTitle>Flatten everything?</DialogTitle>
          <DialogDescription>
            {trader.engine.environment === "real"
              ? <>Flatten cancels this engine's resting orders and closes {positions === null ? "the positions it opened" : positions === 1 ? "the 1 position it opened" : `the ${positions} positions it opened`} on {trader.engine.venue}; positions opened any other way stay. {trader.engine.realOrdersArmed ? "While its first orders need approval, each close waits for yours on the Real dashboard." : "This engine was started without arming its orders, so nothing is sent."} Buys stay blocked until you resume.</>
              : <>Flatten cancels the app's resting orders and closes {positions === null ? "all open positions" : positions === 1 ? "the 1 open position" : `all ${positions} open positions`} on {trader.engine.venue}. Buys stay blocked until you resume.</>}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={close}>Cancel</Button>
          <Button id="flatten-confirm" variant="destructive" disabled={ui.busy !== null} onClick={async () => { if (await actions.flatten()) close() }}>
            Flatten
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ResumeDialog() {
  const { trader, ui, set, actions } = usePanel()
  const [word, setWord] = React.useState("")
  React.useEffect(() => { if (!ui.resumeOpen) setWord("") }, [ui.resumeOpen])
  if (!ui.resumeOpen || !trader) return null
  const close = () => set({ resumeOpen: false })
  const turnsOff = [trader.killSwitch.on ? "HALT" : null, trader.flatten.on ? "Flatten" : null].filter(Boolean).join(" and ")
  const submit = async () => { if (word === "RESUME" && (await actions.resume(word))) close() }
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogContent aria-label="Resume" id="resume-dialog">
        <DialogHeader>
          <DialogTitle>Resume trading?</DialogTitle>
          <DialogDescription>
            This turns {turnsOff || "the stops"} off, so buys may start again. A HALT file in the data folder keeps trading stopped until you delete it.
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <label htmlFor="resume-word" className="text-xs text-muted-foreground">Type RESUME to confirm</label>
          <Input id="resume-word" autoFocus autoComplete="off" value={word} onChange={(event) => setWord(event.target.value)} />
          {ui.error ? <p id="resume-error" role="alert" className="text-xs text-destructive-foreground">{ui.error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button id="resume-confirm" type="submit" disabled={word !== "RESUME" || ui.busy !== null}>Resume</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
