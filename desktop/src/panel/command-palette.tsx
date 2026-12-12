// Ctrl+K palette with the top bar's commands and the screens, as Packdeck's palette.
import * as React from "react"

import { CommandIcon, OctagonXIcon, PlayIcon, RotateCcwIcon, SearchIcon, TrendingDownIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"

import { request, stopped, type HistoryRows, type SearchKind, type SearchResults, type View } from "./model"
import { usePanel } from "./panel-state"
import { groups, searchResults } from "./search-results"
import { SCREENS } from "./shell"
import { fillKey, terms } from "./words"

type PaletteItem = {
  id: string
  title: string
  hint?: string
  subtitle: string
  group?: string
  badge: string
  icon: React.ReactNode
  run: () => void
}

const screens: Record<SearchKind, View> = {
  positions: "overview", plans: "plans", orders: "orders", fills: "orders", risk: "risk", events: "activity",
}

export function CommandPalette() {
  const { trader, ui, set } = usePanel()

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
  return <CommandPaletteDialog key={trader?.engine.startedAt} />
}

function CommandPaletteDialog() {
  const { trader, ui, set, actions } = usePanel()
  // Each visit bypasses the normal filters and scrolls even when reopening the same row.
  const visit = React.useId()
  const [query, setQuery] = React.useState("")
  const [activeId, setActiveId] = React.useState<string>()
  const [answer, setAnswer] = React.useState<SearchResults | null>(null)
  const [error, setError] = React.useState(false)
  const [more, setMore] = React.useState<{ kind: SearchKind; after: string | number; previous: SearchResults }>()
  const q = query.trim().toLowerCase()
  const list = React.useRef<HTMLUListElement>(null)

  const warmed = React.useRef(false)
  React.useEffect(() => {
    let current = true
    if (!warmed.current) {
      warmed.current = true
      request("trader.search", { query: "" }).catch(() => { if (current) setError(true) })
    }
    if (q.length < 2) return () => { current = false }
    let timer: ReturnType<typeof setTimeout>
    function search() {
      request("trader.search", { query: q, kind: more?.kind, after: more?.after }).then(result => {
        if (!current) return
        setError(false)
        if (more) {
          const { kind, previous } = more
          const rows = new Map<string | number, HistoryRows[SearchKind][number]>()
          for (const row of [...previous[kind].rows, ...result[kind].rows]) {
            const key = "seq" in row ? row.seq : "intentId" in row ? fillKey(row) : "id" in row ? row.id : row.positionId
            // A moved order can bring back an earlier match. Keep the returned tail as the next cursor.
            rows.delete(key)
            rows.set(key, row)
          }
          const combined = { ...result, [kind]: { rows: [...rows.values()], more: result[kind].more } }
          for (const other of Object.keys(groups) as SearchKind[]) {
            if (other !== kind && previous[other].rows.length > 5) Object.assign(combined, { [other]: previous[other] })
          }
          setAnswer(combined)
        } else setAnswer(result)
        if (result.reading) timer = setTimeout(search, 250)
      }, () => { if (current) setError(true) })
    }
    search()
    return () => { current = false; clearTimeout(timer) }
  }, [query, more])
  const close = () => set({ paletteOpen: false })
  const icon = (Icon: React.ComponentType<{ className?: string }>) => <Icon className="size-4 text-muted-foreground" />

  // The palette offers what the top bar offers at this moment, so it never sends a request the bar would refuse.
  const items: PaletteItem[] = []
  if (!trader?.killSwitch.on) items.push({ id: "halt", title: "HALT", subtitle: "Stop every new order, closes included", badge: "Control", icon: icon(OctagonXIcon), run: () => { close(); actions.halt() } })
  if (trader && ui.busy === null) {
    if (!trader.killSwitch.on && !trader.flatten.on) items.push({ id: "flatten", title: "Flatten", subtitle: trader.engine.environment === "real" ? "Cancel this engine's resting orders and close the positions it opened" : "Cancel resting orders and close every Demo position", badge: "Control", icon: icon(TrendingDownIcon), run: () => set({ paletteOpen: false, flattenOpen: true, error: null }) })
    if (stopped(trader)) items.push({ id: "resume", title: "Resume", subtitle: "Turn HALT and Flatten off after typing RESUME", badge: "Control", icon: icon(PlayIcon), run: () => set({ paletteOpen: false, resumeOpen: true, error: null }) })
    items.push({ id: "tick", title: terms["Run tick"], hint: "Run tick", subtitle: "Check the account and markets now", badge: "Control", icon: icon(PlayIcon), run: () => { close(); actions.tick() } })
    items.push({ id: "restart", title: "Restart engine", subtitle: "Stop the engine and start it with the saved settings", badge: "Control", icon: icon(RotateCcwIcon), run: () => { close(); actions.restart() } })
  }
  for (const [view, name, Icon, sub, hint] of SCREENS) {
    items.push({ id: `view:${view}`, title: name, subtitle: sub, hint, badge: "Screen", icon: icon(Icon as React.ComponentType<{ className?: string }>), run: () => actions.go(view) })
  }

  const results = q ? items.filter((item) => `${item.title} ${item.subtitle} ${item.hint ?? ""}`.toLowerCase().includes(q)) : items
  if (answer) {
    const found = searchResults(answer, q)
    for (const kind of Object.keys(groups) as SearchKind[]) {
      const label = groups[kind]
      const group = found.filter(item => item.target.kind === kind)
      for (const { target, title, subtitle, hint } of group) {
        results.push({ id: `${kind}:${target.key}`, title, subtitle, hint, badge: label, group: target === group[0].target ? label : undefined,
          icon: icon(SearchIcon), run: () => actions.go(screens[kind], undefined, { ...target, visit }) })
      }
      if (answer[kind].more) {
        results.push({ id: `more:${kind}`, title: `More ${label.toLowerCase()}`, subtitle: `Showing ${group.length}`, badge: label,
          icon: icon(SearchIcon), run: () => setMore({ kind, after: group.at(-1)!.target.key, previous: answer }) })
      }
    }
  }
  if (activeId === undefined && results.length) setActiveId(results[0].id)
  const activeIndex = results.findIndex(item => item.id === activeId)
  const waiting = q.length >= 2 && !answer && !error
  React.useLayoutEffect(() => {
    if (activeIndex === 0) list.current?.scrollTo(0, 0)
    else list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" })
  }, [activeId, activeIndex, answer])

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (results.length) setActiveId(results[(activeIndex + 1) % results.length].id)
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      if (results.length) setActiveId(results[activeIndex <= 0 ? results.length - 1 : activeIndex - 1].id)
    } else if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault()
      results[activeIndex].run()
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
            placeholder="Search commands, screens, stocks, orders and history…"
            maxLength={200}
            className="h-7 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveId(undefined)
              setAnswer(null)
              setMore(undefined)
              setError(false)
              if (list.current) list.current.scrollTop = 0
            }}
            onKeyDown={onInputKeyDown}
          />
          <Kbd>Esc</Kbd>
        </div>
        {error && <p role="status" className="px-3 py-1.5 text-xs text-muted-foreground">History search is unavailable.</p>}
        {answer?.reading && <p role="status" className="px-3 py-1.5 text-xs text-muted-foreground">Reading older history…</p>}
        <ul ref={list} data-settled-query={waiting || answer?.reading || error ? undefined : q} role="listbox" aria-label="Command palette results" className="m-0 max-h-[360px] list-none overflow-auto p-1.5">
          {results.length ? results.map(item => (
            <li key={item.id} role="option" aria-selected={item.id === activeId} data-command={item.id} title={item.hint}>
              {item.group && <div className="px-2.5 pt-2 pb-1 text-[11px] font-semibold text-muted-foreground">{item.group}</div>}
              <button
                type="button"
                onMouseMove={() => setActiveId(item.id)}
                onMouseDown={event => event.preventDefault()}
                onClick={item.run}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs ${item.id === activeId ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"}`}
              >
                {item.icon}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{item.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{item.subtitle}</div>
                </div>
                <Badge variant="secondary" className="shrink-0 text-[10px]">{item.badge}</Badge>
              </button>
            </li>
          )) : !error && !answer?.reading && (
            <li className="flex items-center justify-center gap-1.5 px-3 py-6 text-xs text-muted-foreground"><CommandIcon className="size-3.5" />{waiting ? "Searching…" : "No matching commands, screens or history."}</li>
          )}
        </ul>
      </DialogContent>
    </Dialog>
  )
}
