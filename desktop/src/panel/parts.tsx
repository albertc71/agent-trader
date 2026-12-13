// Small pieces the panel's screens share, all drawn from the design system.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

import { filterRows, type Filter } from "./filter"
import { builtFromTitle, terms } from "./words"

export function Term({ name, lowercase }: { name: keyof typeof terms; lowercase?: boolean }) {
  return <span title={name}>{lowercase ? terms[name].toLowerCase() : terms[name]}</span>
}

// A section's small upper-case heading, as Packdeck's Cap.
export function Cap({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`text-[10.5px] font-semibold tracking-[.06em] text-muted-foreground uppercase ${className}`}>{children}</div>
}

// A button that shows only an icon: its name is its label and its tooltip.
export function IconButton({ label, children, ...props }: Omit<React.ComponentProps<typeof Button>, "size"> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="outline" size="icon" aria-label={label} {...props} />}>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function Metric({ label, value, sub, tone, testId }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "good" | "bad"; testId: string }) {
  return (
    <Card size="sm" data-testid={testId}>
      <CardContent className="flex flex-col gap-1">
        <Cap>{label}</Cap>
        <div className={`metric font-mono text-xl font-semibold tabular-nums ${tone === "good" ? "text-success-foreground" : tone === "bad" ? "text-destructive-foreground" : ""}`}>{value}</div>
        {sub ? <div className="text-xs text-muted-foreground">{sub}</div> : null}
      </CardContent>
    </Card>
  )
}

export function Section({ title, description, action, children, testId }: { title: React.ReactNode; description?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; testId?: string }) {
  return (
    <Card size="sm" data-testid={testId} className="min-w-0">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
        {action ? <CardAction>{action}</CardAction> : null}
      </CardHeader>
      <CardContent className="@container min-w-0 [overflow-wrap:anywhere]">{children}</CardContent>
    </Card>
  )
}

const all: Filter = { stock: "", kind: "" }
const prose = new Set(["Thesis", "Entry", "Headline", "Summary", "Detail", "Why", "Limit", "Gate"])

function FilterSelect({ label, allLabel, value, values, words, onChange }: {
  allLabel: string
  label: string
  value: string
  values: (string | null)[]
  words?: Record<string, string>
  onChange: (value: string) => void
}) {
  const options = new Set([...values, value].filter((v): v is string => !!v))
  return (
    <NativeSelect size="sm" aria-label={label} value={value} title={value || undefined} onChange={event => onChange(event.target.value)}>
      <NativeSelectOption value="">{allLabel}</NativeSelectOption>
      {[...options].sort().map(option => <NativeSelectOption key={option} value={option} title={option}>{words?.[option] ?? option}</NativeSelectOption>)}
    </NativeSelect>
  )
}

export type TableProps<Row> = {
  marked?: Row
  label: string
  columns: string[]
  rows: Row[]
  empty: React.ReactNode
  cells: (row: Row) => React.ReactNode[]
  stock?: (row: Row) => string | null
  kind?: (row: Row) => string
  kinds?: Record<string, string>
  kindLabel?: "kind" | "rating"
}

export function DataTable<Row>({ label, columns, rows, empty, cells, stock, kind, kinds, kindLabel = "kind", marked }: TableProps<Row>) {
  const selected = React.useRef<HTMLTableRowElement>(null)
  const hasMark = marked !== undefined
  React.useLayoutEffect(() => {
    if (hasMark) selected.current?.scrollIntoView({ block: "center" })
  }, [hasMark])
  const [filter, setFilter] = React.useState(all)
  const filtered = filter.stock || filter.kind
  const matches = stock && filtered ? filterRows(rows, filter, stock, kind) : rows
  const headings = columns.map(name => Object.hasOwn(terms, name) ? <span title={name === "Code / config" ? builtFromTitle : name}>{terms[name as keyof typeof terms]}</span> : name)
  const wide = columns.length > 5
  return (
    <>
      {stock && (rows.length > 0 || filtered) ? (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <FilterSelect label={`${label} stock`} allLabel="All stocks" values={rows.map(stock)} value={filter.stock} onChange={stock => setFilter({ ...filter, stock })} />
          {kind && <FilterSelect label={`${label} ${kindLabel}`} allLabel={`All ${kindLabel}s`} values={rows.map(kind)} words={kinds} value={filter.kind} onChange={kind => setFilter({ ...filter, kind })} />}
          {filtered && <Button size="sm" variant="outline" onClick={() => setFilter(all)}>Clear filters</Button>}
        </div>
      ) : null}
      {!matches.length ? <p className="empty rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">{filtered ? "No rows match" : empty}</p> : (
        <Table aria-label={label} className={wide ? "text-[13px] @max-[48rem]:block" : ""}>
          <TableHeader className={wide ? "@max-[48rem]:sr-only" : ""}>
            <TableRow>{headings.map((heading, i) => <TableHead key={i} className="px-1.5 whitespace-normal [overflow-wrap:normal]">{heading}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody className={wide ? "@max-[48rem]:block" : ""}>
            {matches.map((row, index) => (
              <TableRow key={index} ref={marked === row ? selected : undefined} aria-current={marked === row || undefined}
                className={`aria-[current=true]:bg-brand-soft aria-[current=true]:ring-1 aria-[current=true]:ring-brand aria-[current=true]:ring-inset ${wide ? "@max-[48rem]:grid @max-[48rem]:grid-cols-3" : ""}`}>
                {cells(row).map((cell, i) => (
                  <TableCell key={i} className={prose.has(columns[i]) ? "col-span-full min-w-28 px-1.5 break-words whitespace-normal [overflow-wrap:anywhere]!" : "px-1.5"}>
                    {wide && <span data-column-label="" className="hidden text-xs whitespace-normal text-muted-foreground [overflow-wrap:normal] @max-[48rem]:block">{headings[i]}</span>}
                    {cell}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  )
}

export const Mono = ({ children }: { children: React.ReactNode }) => <span className="font-mono text-xs">{children}</span>
