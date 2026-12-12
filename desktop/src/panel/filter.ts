export type Filter = { stock: string; kind: string }

export function filterRows<Row>(rows: Row[], filter: Filter, stock: (row: Row) => string | null, kind?: (row: Row) => string): Row[] {
  return rows.filter(row => (!filter.stock || stock(row) === filter.stock) && (!filter.kind || kind?.(row) === filter.kind))
}
