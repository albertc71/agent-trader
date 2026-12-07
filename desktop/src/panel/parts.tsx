// Small pieces the panel's screens share, all drawn from the design system.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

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

export function Section({ title, description, action, children, testId }: { title: string; description?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; testId?: string }) {
  return (
    <Card size="sm" data-testid={testId} className="min-w-0">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
        {action ? <CardAction>{action}</CardAction> : null}
      </CardHeader>
      <CardContent className="min-w-0">{children}</CardContent>
    </Card>
  )
}

export function DataTable<Row>({ label, columns, rows, empty, cells }: {
  label: string
  columns: string[]
  rows: Row[]
  empty: string
  cells: (row: Row) => React.ReactNode[]
}) {
  if (!rows.length) return <p className="empty rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">{empty}</p>
  return (
    <Table aria-label={label}>
      <TableHeader>
        <TableRow>{columns.map((column) => <TableHead key={column}>{column}</TableHead>)}</TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, index) => (
          <TableRow key={index}>{cells(row).map((cell, column) => <TableCell key={column} className="max-w-[360px] truncate">{cell}</TableCell>)}</TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

export const Mono = ({ children }: { children: React.ReactNode }) => <span className="font-mono text-xs">{children}</span>
