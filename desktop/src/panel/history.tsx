import * as React from "react"

import { Button } from "@/components/ui/button"
import { listChanges, listCursor, request, type HistoryRows, type ListQuery, type TraderState } from "./model"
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

type Loaded<K extends LongList> = {
  rows: Row<K>[]; more: boolean; engine: string | null; revision: number; names: string; limit: number
}

function sortKey(row: Row<LongList>) {
  if ("updatedAt" in row) return [row.updatedAt, row.createdAt, row.id].join("\0")
  if ("intentId" in row) return [row.executedAt, fillKey(row)].join("\0")
  return keyOf(row)
}

async function readList<K extends LongList>(list: K, count: number, from: ListQuery["from"], newest: Row<K>[],
  page: Loaded<K> | undefined, revision: number, names: string, cancelled: () => boolean) {
  const changes = page ? await listChanges(list, page.revision, revision) : null
  const rows: Row<K>[] = []
  let more = true
  async function append(limit: number, previous?: Row<K>) {
    const start = previous ? { after: listCursor(previous) } : { from }
    const answer = await request("trader.search", { list, limit, ...start } as ListQuery<K>)
    rows.push(...answer.rows)
    more = answer.more
  }
  if (page && changes && page.rows.length) {
    const old = page.rows
    const key = (k: string[] | number | null) => Array.isArray(k) ? k.join("\0") : k
    const changed = changes.map(c => ({ before: key(c.before), after: key(c.after) }))
    const target = from && sortKey(old[0])
    if (!target || !changed.some(c => c.before === target && c.after !== target)) {
      more = page.more
      // Use the old boundaries on both sides. Inserts and moves can change a chunk's length.
      for (let i = 0; i < old.length && rows.length < count && !cancelled();) {
        const end = Math.min(old.length, i + (i || from || list !== "risk" ? 40 : 50))
        const last = end === old.length
        const chunk = old.slice(i, end)
        const inside = (k: string | number | null) => k !== null && (!target || k <= target) &&
          (!i || k < sortKey(old[i - 1])) && (last && !page.more || k >= sortKey(old[end - 1]))
        const affected = changed.filter(c => inside(c.before) || inside(c.after))
        const unknown = page.names !== names && chunk.some(row => "symbol" in row && !row.symbol)
        if (affected.length || unknown) {
          const delta = affected.reduce((n, c) => n + Number(inside(c.after)) - Number(inside(c.before)), 0)
          const size = Math.min(count - rows.length, last ? count : chunk.length + delta)
          if (size > 0) await append(size, old[i - 1])
        } else {
          rows.push(...chunk)
          if (last) more = page.more
        }
        i = end
      }
      if (rows.length > count) { rows.length = count; more = true }
    }
  } else if (!from) rows.push(...newest)
  while (more && rows.length < count && !cancelled()) await append(Math.min(400, count - rows.length), rows.at(-1))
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
  const revision = t.revisions[list]
  const names = list === "fills" || list === "orders"
    ? JSON.stringify([t.namedInstruments, t.account.positions.map(p => [p.positionId, p.symbol]), t.revisions.orders]) : ""
  const [loaded, setPage] = React.useState<Loaded<K>>()
  const page = loaded?.engine === t.engine.startedAt ? loaded : undefined
  const [error, setError] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  React.useEffect(() => {
    if (!active || !requested.limit || (page?.revision === revision && page.names === names && page.limit === requested.limit)) return
    let cancelled = false
    readList(list, requested.limit, target?.key, rows, page, revision, names, () => cancelled).then(answer => {
      if (cancelled) return
      setPage({ ...answer, engine: t.engine.startedAt, revision, names, limit: requested.limit })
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
