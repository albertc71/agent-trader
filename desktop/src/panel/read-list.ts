// Reads a long list as far as Show older has taken it, re-reading only the parts that changed.
import { listChanges, listCursor, request, type HistoryRows, type ListQuery, type TraderState } from "./model.ts"
import { fillKey } from "./words.ts"

export type LongList = keyof TraderState["older"]
export type Row<K extends LongList> = HistoryRows[K][number]

export function keyOf(row: Row<LongList>) {
  if ("seq" in row) return row.seq
  if ("intentId" in row) return fillKey(row)
  return row.id
}

export type Loaded<K extends LongList> = {
  rows: Row<K>[]; more: boolean; engine: string | null; names: string; limit: number
  // The poll revision this was loaded for, and the log position its rows were read at.
  polled: number; revision: number
}

function sortKey(row: Row<LongList>) {
  if ("updatedAt" in row) return [row.updatedAt, row.createdAt, row.id].join("\0")
  if ("intentId" in row) return [row.executedAt, fillKey(row)].join("\0")
  return keyOf(row)
}

// Every read must be at one log position, or a change would be counted again on the next refresh.
// A read at a newer one abandons the attempt and returns that position instead.
async function readAt<K extends LongList>(list: K, count: number, from: ListQuery["from"], newest: Row<K>[],
  page: Loaded<K> | undefined, at: number, names: string, cancelled: () => boolean) {
  const changes = page ? await listChanges(list, page.revision, at) : null
  let moved: number | undefined
  const rows: Row<K>[] = []
  let more = true
  async function append(limit: number, previous?: Row<K>) {
    const start = previous ? { after: listCursor(previous) } : { from }
    const answer = await request("trader.search", { list, limit, ...start } as ListQuery<K>)
    if (answer.revision !== at) moved = answer.revision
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
      for (let i = 0; i < old.length && rows.length < count && moved === undefined && !cancelled();) {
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
  while (more && rows.length < count && moved === undefined && !cancelled()) await append(Math.min(400, count - rows.length), rows.at(-1))
  return { rows, more, moved }
}

export async function readList<K extends LongList>(list: K, count: number, from: ListQuery["from"], newest: Row<K>[],
  page: Loaded<K> | undefined, polled: number, names: string, cancelled: () => boolean) {
  let revision = Math.max(polled, page?.revision ?? polled)
  for (;;) {
    const { rows, more, moved } = await readAt(list, count, from, newest, page, revision, names, cancelled)
    if (moved === undefined || cancelled()) return { rows, more, revision }
    // The poll's newest rows are now behind; read them again with the rest.
    revision = moved
    newest = []
  }
}
