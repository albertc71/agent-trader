// The first check can end after the positions are ready, and the poll would show its time up to 2 s late.
// The bound leaves a slow check to the poll.
const CHECK_READ_DELAYS_MS = [100, 200, 400, 800]

export function createActivation<State extends { engine: { startedAt: string | null }; status: { running: boolean; lastTickAt: string | null } }>(
  request: (name: "trader.start" | "trader.state") => Promise<State>,
  show: (state: State) => void,
  failed: (error: unknown) => void,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
) {
  const activated = new Set<string | null>()
  let pending: Promise<State> | undefined

  async function awaitFirstCheck(state: State) {
    for (const delay of CHECK_READ_DELAYS_MS) {
      if (!state.status.running || state.status.lastTickAt !== null) return
      await wait(delay)
      state = await request("trader.state")
      if (state.status.running) show(state)
    }
  }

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
        if (!state.status.running) return
        show(state)
        void awaitFirstCheck(state).catch(failed)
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
