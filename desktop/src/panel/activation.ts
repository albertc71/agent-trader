export function createActivation<State extends { engine: { startedAt: string | null }; status: { running: boolean } }>(
  request: (name: "trader.start" | "trader.state") => Promise<State>,
  show: (state: State) => void,
  failed: (error: unknown) => void,
) {
  const activated = new Set<string | null>()
  let pending: Promise<State> | undefined

  return (next: State) => {
    if (next.status.running) return show(next)
    const { startedAt } = next.engine
    if (activated.has(startedAt)) return
    activated.add(startedAt)

    // The loop runs while start waits for positions. A late state reply must not replace them or hide a start error.
    const start = request("trader.start")
    pending = start
    void start.then(
      state => {
        if (pending !== start) return
        pending = undefined
        if (state.status.running) show(state)
      },
      error => {
        if (pending !== start) return
        pending = undefined
        activated.delete(startedAt)
        failed(error)
      },
    )
    void request("trader.state").then(
      state => { if (pending === start && state.status.running) show(state) },
      error => { if (pending === start) failed(error) },
    )
  }
}
