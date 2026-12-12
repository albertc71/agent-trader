// Ctrl+K palette with the top bar's commands and the screens, as Packdeck's palette.
import * as React from "react"

import { CommandIcon, OctagonXIcon, PlayIcon, RotateCcwIcon, SearchIcon, TrendingDownIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"

import { stopped } from "./model"
import { usePanel } from "./panel-state"
import { SCREENS } from "./shell"
import { terms } from "./words"

type PaletteItem = {
  id: string
  title: string
  hint?: string
  subtitle: string
  badge: string
  icon: React.ReactNode
  run: () => void
}

export function CommandPalette() {
  const { ui, set } = usePanel()

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault()
        set((s) => ({ paletteOpen: !s.paletteOpen }))
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [set])

  if (!ui.paletteOpen) return null
  return <CommandPaletteDialog />
}

function CommandPaletteDialog() {
  const { trader, ui, set, actions } = usePanel()
  const [query, setQuery] = React.useState("")
  const [activeIndex, setActiveIndex] = React.useState(0)
  const close = () => set({ paletteOpen: false })
  const icon = (Icon: React.ComponentType<{ className?: string }>) => <Icon className="size-4 text-muted-foreground" />

  // The palette offers what the top bar offers at this moment, so it never sends a request the bar would refuse.
  const items: PaletteItem[] = []
  if (trader && !trader.killSwitch.on) items.push({ id: "halt", title: "HALT", subtitle: "Stop every new order, closes included", badge: "Control", icon: icon(OctagonXIcon), run: () => { close(); actions.halt() } })
  if (trader && ui.busy === null) {
    if (!trader.killSwitch.on && !trader.flatten.on) items.push({ id: "flatten", title: "Flatten", subtitle: trader.engine.environment === "real" ? "Cancel this engine's resting orders and close the positions it opened" : "Cancel resting orders and close every Demo position", badge: "Control", icon: icon(TrendingDownIcon), run: () => set({ paletteOpen: false, flattenOpen: true, error: null }) })
    if (stopped(trader)) items.push({ id: "resume", title: "Resume", subtitle: "Turn HALT and Flatten off after typing RESUME", badge: "Control", icon: icon(PlayIcon), run: () => set({ paletteOpen: false, resumeOpen: true, error: null }) })
    items.push({ id: "tick", title: terms["Run tick"], hint: "Run tick", subtitle: "Check the account and markets now", badge: "Control", icon: icon(PlayIcon), run: () => { close(); actions.tick() } })
    items.push({ id: "restart", title: "Restart engine", subtitle: "Stop the engine and start it with the saved settings", badge: "Control", icon: icon(RotateCcwIcon), run: () => { close(); actions.restart() } })
  }
  for (const [view, name, Icon, sub, hint] of SCREENS) {
    items.push({ id: `view:${view}`, title: name, subtitle: sub, hint, badge: "Screen", icon: icon(Icon as React.ComponentType<{ className?: string }>), run: () => actions.go(view) })
  }

  const q = query.trim().toLowerCase()
  const results = q ? items.filter((item) => `${item.title} ${item.subtitle} ${item.hint ?? ""}`.toLowerCase().includes(q)) : items
  const clampedIndex = activeIndex >= results.length ? 0 : activeIndex

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((i) => (results.length ? (i + 1) % results.length : 0))
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((i) => (results.length ? (i - 1 + results.length) % results.length : 0))
    } else if (event.key === "Enter" && results[clampedIndex]) {
      event.preventDefault()
      results[clampedIndex].run()
    }
  }

  return (
    <Dialog open onOpenChange={(open) => set({ paletteOpen: open })}>
      <DialogContent
        showCloseButton={false}
        aria-label="Command palette"
        className="command-palette top-[12vh] max-w-[560px] translate-y-0 gap-0 overflow-hidden p-0 shadow-2xl sm:max-w-[560px]"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3 py-2.5">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            id="palette-search"
            autoFocus
            aria-label="Command palette search"
            placeholder="Search commands and screens..."
            className="h-7 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActiveIndex(0) }}
            onKeyDown={onInputKeyDown}
          />
          <Kbd>Esc</Kbd>
        </div>
        <ul role="listbox" aria-label="Command palette results" className="m-0 max-h-[360px] list-none overflow-auto p-1.5">
          {results.length ? results.map((item, idx) => (
            <li key={item.id} role="option" aria-selected={idx === clampedIndex} data-command={item.id} title={item.hint}>
              <button
                type="button"
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={item.run}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs ${idx === clampedIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"}`}
              >
                {item.icon}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{item.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{item.subtitle}</div>
                </div>
                <Badge variant="secondary" className="shrink-0 text-[10px]">{item.badge}</Badge>
              </button>
            </li>
          )) : (
            <li className="flex items-center justify-center gap-1.5 px-3 py-6 text-xs text-muted-foreground"><CommandIcon className="size-3.5" />No matching commands or screens.</li>
          )}
        </ul>
      </DialogContent>
    </Dialog>
  )
}
