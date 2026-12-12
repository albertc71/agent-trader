import * as React from "react"

import { Button } from "@/components/ui/button"
import type { TraderState } from "./model"
import type { Target } from "./panel-state"
import { DataTable, type TableProps } from "./parts"
import { keyOf, readList, type Loaded, type LongList, type Row } from "./read-list"

type HistoryProps<K extends LongList> = TableProps<Row<K>> & {
  list: K
  t: TraderState
  target?: Target
  back?: () => void
  active?: boolean
  last?: Row<K> | null
}

export function HistoryTable<K extends LongList>(props: HistoryProps<K>) {
  const target = props.target?.kind === props.list ? props.target : undefined
  return (
    <>
      <div hidden={!!target}>
        <ListTable {...props} target={undefined} active={!target && props.active !== false} />
      </div>
      {target && <ListTable key={target.visit} {...props} target={target} />}
    </>
  )
}

function ListTable<K extends LongList>({ list, t, rows, target, last, back, active = true, ...table }: HistoryProps<K>) {
  const [requested, setRequested] = React.useState({ limit: target ? 40 : 0 })
  const revision = t.revisions[list]
  const names = list === "fills" || list === "orders"
    ? JSON.stringify([t.namedInstruments, t.account.positions.map(p => [p.positionId, p.symbol]), t.revisions.orders]) : ""
  const [loaded, setPage] = React.useState<Loaded<K>>()
  const page = loaded?.engine === t.engine.startedAt ? loaded : undefined
  const [error, setError] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  React.useEffect(() => {
    if (!active || !requested.limit || (page?.polled === revision && page.names === names && page.limit === requested.limit)) return
    let cancelled = false
    readList(list, requested.limit, target?.key, rows, page, revision, names, () => cancelled).then(answer => {
      if (cancelled) return
      setPage({ ...answer, engine: t.engine.startedAt, polled: revision, names, limit: requested.limit })
      setLoading(false)
      setError(false)
    }, () => {
      if (cancelled) return
      setLoading(false)
      setError(true)
    })
    return () => { cancelled = true }
  }, [list, requested, target, revision, names, t.engine.startedAt, page, active])

  const loadedRows = page?.rows ?? rows
  const shown = last && !target && !loadedRows.some(row => keyOf(row) === keyOf(last)) ? [...loadedRows, last] : loadedRows
  const more = page?.more ?? t.older[list]
  return (
    <>
      {target && <Button size="sm" variant="outline" className="mb-2" onClick={back}>Back to newest</Button>}
      {error && <p role="alert" className="text-xs text-destructive-foreground">Could not read history.</p>}
      {target && !page ? !error && <p className="text-xs">Reading history…</p> : (
        <>
          <DataTable {...table} rows={shown} marked={target && shown.length && keyOf(shown[0]) === target.key ? shown[0] : undefined} />
          {more && <Button size="sm" variant="outline" className="mt-2" disabled={loading}
            onClick={() => {
              setLoading(true)
              setRequested({ limit: loadedRows.length + 40 })
            }}>Show older</Button>}
        </>
      )}
    </>
  )
}
