import * as React from "react"

import { Button } from "@/components/ui/button"
import { listCursor, request, type HistoryRows, type ListQuery, type TraderState } from "./model"
import type { Target } from "./panel-state"
import { DataTable, type TableProps } from "./parts"
import { fillKey } from "./words"

type LongList = keyof TraderState["older"]
type Row<K extends LongList> = HistoryRows[K][number]

function keyOf(row: Row<LongList>) {
  if ("seq" in row) return row.seq
  if ("intentId" in row) return fillKey(row)
  return row.id
}

async function readList<K extends LongList>(list: K, count: number, from: ListQuery["from"], previous: Row<K>[], cancelled: () => boolean) {
  const rows = previous.slice()
  let more = true
  while (more && rows.length < count && !cancelled()) {
    const limit = Math.min(400, count - rows.length)
    const start = rows.length ? { after: listCursor(rows.at(-1)!) } : { from }
    const page = await request("trader.search", { list, limit, ...start } as ListQuery<K>)
    rows.push(...page.rows)
    more = page.more
  }
  return { rows, more }
}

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
  const revisions: Partial<Record<LongList, string>> = t.revisions
  const source = requested.limit ? JSON.stringify([rows, t.older[list], revisions[list]]) : ""
  const [loaded, setPage] = React.useState<{ rows: Row<K>[]; more: boolean; engine: string | null; source: string; limit: number }>()
  const page = loaded?.engine === t.engine.startedAt ? loaded : undefined
  const [error, setError] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  React.useEffect(() => {
    if (!active || !requested.limit || (page?.source === source && page.limit === requested.limit)) return
    let cancelled = false
    const previous = page?.source === source ? page.rows : target ? [] : rows
    readList(list, requested.limit, target?.key, previous, () => cancelled).then(answer => {
      if (cancelled) return
      setPage({ ...answer, engine: t.engine.startedAt, source, limit: requested.limit })
      setLoading(false)
      setError(false)
    }, () => {
      if (cancelled) return
      setLoading(false)
      setError(true)
    })
    return () => { cancelled = true }
  }, [list, requested, target, source, t.engine.startedAt, page, active])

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
