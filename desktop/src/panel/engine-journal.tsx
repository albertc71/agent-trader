import type * as React from "react";
import type { DashboardState } from "../../../src/loop/service.ts";
import { orderKinds, orderStates } from "./words";

export const JOURNALS = ["Orders", "Fills", "Not settled"] as const;
export type Journal = typeof JOURNALS[number];
export const asTime = (text: string) => new Date(text).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return <div className="overflow-x-auto"><table className="w-full border-collapse text-left text-sm [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2">
    <thead className="bg-muted text-muted-foreground"><tr>{headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
    <tbody className="divide-y">{children}</tbody>
  </table></div>;
}

export function JournalRows({ journal, engine }: { journal: Journal; engine: { orders: Pick<DashboardState["orders"], "recentIntents" | "fills"> & { unresolved: (DashboardState["orders"]["unresolved"][number] & { holdReason: string | null })[] }; older: Pick<DashboardState["older"], "orders" | "fills"> } }) {
  if (journal === "Fills") {
    if (engine.orders.fills.length === 0) return <p>No fills recorded.</p>;
    return <>
      <Table headers={["Stock", "Side", "Units", "Price", "Order", "Executed"]}>
        {engine.orders.fills.map((fill, index) => <tr key={`${fill.intentId}:${fill.executedAt}:${index}`}>
          <td>{fill.symbol ?? fill.instrument}</td><td>{fill.kind === "open" ? "Buy" : "Sell"}</td><td>{fill.units}</td>
          <td>{fill.price}</td><td>{fill.orderId ?? "—"}</td><td>{asTime(fill.executedAt)}</td>
        </tr>)}
      </Table>
      {engine.older.fills && <p className="mt-2 text-muted-foreground">Showing the newest 40 fills.</p>}
    </>;
  }
  const pending = journal === "Not settled";
  const rows = pending ? engine.orders.unresolved.map(row => ({ ...row, detail: row.holdReason ?? row.detail })) : engine.orders.recentIntents;
  if (!rows.length) return <p>{pending ? "No unsettled orders." : "No orders recorded."}</p>;
  return <>
    <Table headers={["Stock", "Action", "State", "Order", "Saved", pending ? "Why it is held" : "Detail"]}>
      {rows.map(row => <tr key={row.id}>
        <td>{row.symbol ?? "Unknown stock"}</td><td>{orderKinds[row.kind]}</td><td>{orderStates[row.state]}</td><td>{row.orderId ?? "—"}</td><td>{asTime(row.createdAt)}</td>
        <td>{row.detail || "—"}</td>
      </tr>)}
    </Table>
    {!pending && engine.older.orders && <p className="mt-2 text-muted-foreground">Showing the newest 40 orders.</p>}
  </>;
}
