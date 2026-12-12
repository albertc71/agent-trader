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
  // The engine last asked to start, and the one whose first check time has arrived.
  let latest: string | null = null
  let checked: string | null = null

  function noteCheck(state: State) {
    if (state.status.lastTickAt !== null) checked = state.engine.startedAt
  }

  // The reads belong to one engine: a restart or a poll that already brought its check time ends them.
  async function awaitFirstCheck(startedAt: string | null) {
    const wanted = () => latest === startedAt && checked !== startedAt
    for (const delay of CHECK_READ_DELAYS_MS) {
      if (!wanted()) return
      await wait(delay)
      if (!wanted()) return
      const state = await request("trader.state")
      if (!wanted() || state.engine.startedAt !== startedAt || !state.status.running) return
      noteCheck(state)
      show(state)
    }
  }

  return (next: State) => {
    noteCheck(next)
    if (next.status.running) return show(next)
    const { startedAt } = next.engine
    if (activated.has(startedAt)) return
    activated.add(startedAt)
    latest = startedAt

    // The loop runs while start waits for positions. A late state reply must not replace them or hide a start error.
    const start = request("trader.start")
    pending = start
    void start.then(
      state => {
        if (pending !== start) return
        pending = undefined
        if (!state.status.running) return
        noteCheck(state)
        show(state)
        void awaitFirstCheck(startedAt).catch(error => { if (latest === startedAt) failed(error) })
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
