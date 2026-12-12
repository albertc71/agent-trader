// The panel's state: the engine's latest answer, which screen and dialogs are open, and the actions the
// screens, top bar and palette share.
import * as React from "react"
import { flushSync } from "react-dom"

import { request, type TraderState, type View } from "./model"
import { terms } from "./words"

const POLL_MS = 2000

type Ui = {
  paletteOpen: boolean
  resumeOpen: boolean
  flattenOpen: boolean
  // The request running now, such as "HALT"; the buttons that send requests wait for it.
  busy: string | null
  error: string | null
  notice: string | null
}

export type ErrorLink = { message: string; title?: string; detail?: string | null; symbol?: string | null }
type Destination = { view: View; linkedError?: ErrorLink }

type Panel = {
  trader: TraderState | null
  // Why the engine gives no state, such as another engine holding the data folder.
  engineError: string | null
  ui: Ui
  set: (patch: Partial<Ui> | ((ui: Ui) => Partial<Ui>)) => void
  actions: {
    go: (view: View, linkedError?: ErrorLink) => void
    halt: () => void
    resume: (confirm: string) => Promise<boolean>
    flatten: () => Promise<boolean>
    tick: () => void
    restart: () => void
    apply: (next: TraderState) => void
  }
}

const ViewContext = React.createContext<Destination>({ view: "overview" })
export const useDestination = () => React.useContext(ViewContext)
export const useView = () => useDestination().view

const PanelContext = React.createContext<Panel | null>(null)

export function usePanel(): Panel {
  const panel = React.useContext(PanelContext)
  if (!panel) throw new Error("usePanel needs a PanelProvider")
  return panel
}

export function PanelProvider({ children }: { children: React.ReactNode }) {
  const [trader, setTrader] = React.useState<TraderState | null>(null)
  const [engineError, setEngineError] = React.useState<string | null>(null)
  const [destination, setDestination] = React.useState<Destination>({ view: "overview" })
  const [ui, setUi] = React.useState<Ui>({ paletteOpen: false, resumeOpen: false, flattenOpen: false, busy: null, error: null, notice: null })
  const set = React.useCallback((patch: Partial<Ui> | ((ui: Ui) => Partial<Ui>)) => setUi((current) => ({ ...current, ...(typeof patch === "function" ? patch(current) : patch) })), [])

  const failed = React.useCallback((error: unknown) => {
    setEngineError(error instanceof Error ? error.message : String(error))
  }, [])

  const apply = React.useCallback((next: TraderState) => {
    const show = (state: TraderState) => {
      if (!state.status.running) return
      setTrader(current => current && JSON.stringify(current) === JSON.stringify(state) ? current : state)
      setEngineError(null)
    }
    if (next.status.running) return show(next)

    // The loop runs while start waits for positions. A late state reply must not replace them or hide a start error.
    let starting = true
    void request("trader.start").then(
      state => { starting = false; show(state) },
      error => { starting = false; failed(error) },
    )
    void request("trader.state").then(
      state => { if (starting) show(state) },
      error => { if (starting) failed(error) },
    )
  }, [failed])

  const refresh = React.useCallback(() => request("trader.state").then(apply, failed), [apply, failed])

  // The engine is asked every two seconds while the window is visible, and at once when it shows again.
  React.useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    const schedule = () => {
      if (timer) clearInterval(timer)
      timer = null
      if (document.visibilityState !== "visible") return
      void refresh()
      timer = setInterval(() => void refresh(), POLL_MS)
    }
    schedule()
    document.addEventListener("visibilitychange", schedule)
    return () => {
      document.removeEventListener("visibilitychange", schedule)
      if (timer) clearInterval(timer)
    }
  }, [refresh])

  // A control's request: its answer replaces the state at once rather than at the next poll, and its
  // refusal shows as the error.
  const run = React.useCallback(async (label: string, send: () => Promise<TraderState>, done?: string): Promise<boolean> => {
    set({ busy: label, error: null, notice: null })
    try {
      apply(await send())
      set({ busy: null, notice: done ?? null })
      return true
    } catch (error) {
      set({ busy: null, error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }, [apply, set])

  const actions = React.useMemo<Panel["actions"]>(() => ({
    go: (view, linkedError) => flushSync(() => {
      setDestination({ view, linkedError })
      setUi(current => current.paletteOpen ? { ...current, paletteOpen: false } : current)
    }),
    // HALT is one click with no dialog, and it goes out even while another request runs (the engine answers
    // requests side by side), so it leaves the busy mark of that request alone: stopping is never harder than resuming.
    halt: () => void request("trader.halt").then(
      (next) => { apply(next); set({ error: null, notice: "HALT is on: every new order is stopped, closes included." }) },
      (error: unknown) => set({ error: error instanceof Error ? error.message : String(error) }),
    ),
    resume: (confirm) => run("Resume", () => request("trader.resume", { confirm }), "Trading resumed."),
    flatten: () => run("Flatten", () => request("trader.flatten"), "Flatten is on: resting orders are cancelled and positions are closing."),
    tick: () => void run(terms["Run tick"], () => request("trader.tick"), terms["Tick finished."]),
    restart: () => void run("Restart engine", () => request("trader.restart"), "Engine restarted with the saved settings."),
    apply,
  }), [apply, run, set])

  const value = React.useMemo(() => ({ trader, engineError, ui, set, actions }), [trader, engineError, ui, set, actions])
  return <PanelContext.Provider value={value}><ViewContext.Provider value={destination}>{children}</ViewContext.Provider></PanelContext.Provider>
}
