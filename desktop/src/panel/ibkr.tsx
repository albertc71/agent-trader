import * as React from "react";
import { createRoot } from "react-dom/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { IBKR_MODES, type IbkrMode } from "../ibkr-requests";
import type { IbkrCard } from "../ibkr-worker";
import { PlanCard } from "./plan-card";
import { orderKinds, orderStates, pauseReason } from "./words";

const LABEL = { paper: "IBKR Paper", live: "IBKR Live" } as const;
const JOURNALS = ["Orders", "Fills", "Not settled"] as const;
type Journal = typeof JOURNALS[number];
type Snapshot = Record<IbkrMode, IbkrCard>;
type Confirm = { mode: IbkrMode; command: "resume" | "flatten" | "start" };
const asTime = (text: string) => new Date(text).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const receipt = (error: unknown) => error instanceof Error ? error.message : String(error);
const money = (cents: number) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "USD", currencyDisplay: "code" }).format(cents / 100);

function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return <div className="overflow-x-auto"><table className="w-full border-collapse text-left text-sm [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2">
    <thead className="bg-muted text-muted-foreground"><tr>{headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
    <tbody className="divide-y">{children}</tbody>
  </table></div>;
}

function JournalRows({ journal, engine }: { journal: Journal; engine: NonNullable<IbkrCard["engine"]> }) {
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

function IbkrPanel() {
  const [snapshot, setSnapshot] = React.useState<Snapshot | null>(null);
  const [selection, select] = React.useState<{ mode: IbkrMode; journal: Journal } | null>(null);
  const [confirm, setConfirm] = React.useState<Confirm | null>(null);
  const [word, setWord] = React.useState("");
  const [failure, setFailure] = React.useState<{ mode: IbkrMode; message: string } | null>(null);
  const [readFailure, setReadFailure] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<Record<IbkrMode, number>>({ paper: 0, live: 0 });
  const requestCount = React.useRef(0);
  const changing = React.useRef(0);
  React.useEffect(() => {
    let alive = true;
    let reading = false;
    const read = async () => {
      if (changing.current || reading || document.hidden) return;
      reading = true;
      const epoch = requestCount.current;
      try {
        const next = await window.traderRequest("ibkr.state") as Snapshot;
        if (alive && epoch === requestCount.current) { setSnapshot(next); setReadFailure(null); }
      } catch (error) {
        if (alive && epoch === requestCount.current) setReadFailure(receipt(error));
      } finally { reading = false; }
    };
    void read();
    const timer = setInterval(() => { void read(); }, 2_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  async function run(mode: IbkrMode, command: string, extra?: Record<string, unknown>) {
    requestCount.current += 1;
    changing.current += 1;
    setBusy(old => ({ ...old, [mode]: old[mode] + 1 }));
    setFailure(null);
    try {
      const next = await window.traderRequest("ibkr.action", { ...extra, mode, command }) as Snapshot;
      // Responses from the other engine must not replace its newer card while actions overlap.
      setSnapshot(old => old ? { ...old, [mode]: next[mode] } : next);
      setReadFailure(null);
      return true;
    } catch (error) {
      setFailure({ mode, message: `${LABEL[mode]}: ${receipt(error)}` });
      return false;
    } finally {
      changing.current -= 1;
      setBusy(old => ({ ...old, [mode]: old[mode] - 1 }));
    }
  }

  const openConfirm = (target: Confirm) => { setFailure(null); setWord(""); setConfirm(target); };
  const requiredWord = confirm?.command === "resume" ? "RESUME" : confirm?.command === "start" ? "ARM RECORDED LIVE" : null;
  const selected = selection && snapshot?.[selection.mode].engine;
  const real = snapshot?.live.engine?.real;
  const { plans, aiPausedFor, lastLoopError } = snapshot?.live.engine ?? {};

  return <main className="mx-auto flex max-w-6xl flex-col gap-5 p-6 text-sm">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-xl font-semibold">Interactive Brokers engines</h1>
        <p className="mt-1 text-muted-foreground">Open a recorded engine without connecting to Interactive Brokers.</p></div>
      <Badge variant="secondary">Recorded Gateway only</Badge>
    </header>
    {readFailure && <Alert variant="destructive"><AlertTitle>Engine status is unavailable</AlertTitle><AlertDescription>{readFailure}</AlertDescription></Alert>}
    {failure && <Alert variant="destructive"><AlertTitle>Action refused</AlertTitle><AlertDescription>{failure.message}</AlertDescription></Alert>}
    <div className="grid gap-4 md:grid-cols-2">
      {IBKR_MODES.map(mode => {
        const card = snapshot?.[mode];
        const engine = card?.engine;
        const disabled = busy[mode] !== 0 || Boolean(readFailure);
        return <Card role="region" aria-labelledby={`${mode}-heading`} key={mode}>
          <CardHeader>
            <h2 id={`${mode}-heading`} className="text-base font-semibold">{LABEL[mode]}</h2>
            <p className="text-muted-foreground">{mode === "paper" ? "Orders are refused. Journal and reconciliation only." : "Simulates the Real caps. Recorded orders are held unless armed."}</p>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-2" aria-label={`${LABEL[mode]} status`}>
              <Badge variant="outline">{!card ? "Loading" : !engine ? "Stopped" : engine.session.state === "ready" ? "Recorded session confirmed" : "Session unconfirmed"}</Badge>
              {engine?.real && <Badge variant="outline">{engine.real.ordersArmed ? "Recorded orders armed" : "Orders held"}</Badge>}
              {engine?.killSwitch.on && <Badge variant="destructive">HALT on</Badge>}
              {engine?.flatten.on && <Badge variant="secondary">Flatten on</Badge>}
            </div>
            {engine?.session.notice && <Alert variant="warning"><AlertTitle>{engine.session.notice}</AlertTitle>
              <AlertDescription>The recording reproduces a sign-in pause. No sign-in or connection is attempted.</AlertDescription></Alert>}
            {engine?.status.lastError && <p role="status" className="text-muted-foreground">{engine.status.lastError}</p>}
            {card && !card.available && !engine && <p className="text-muted-foreground">No recording configured for this engine.</p>}
            <div className="flex flex-wrap gap-2">
              {!engine ? <>
                <Button disabled={!card?.available || disabled} onClick={() => { void run(mode, "start"); }}>Start {mode === "live" ? "held" : "Paper"}</Button>
                {mode === "live" && <Button variant="outline" disabled={!card?.available || disabled} onClick={() => openConfirm({ mode, command: "start" })}>Arm recorded Live</Button>}
              </> : <>
                <Button variant="destructive" disabled={engine.killSwitch.on} onClick={() => { void run(mode, "halt"); }}>HALT</Button>
                <Button variant="outline" disabled={disabled || (!engine.killSwitch.on && !engine.flatten.on)} onClick={() => openConfirm({ mode, command: "resume" })}>Resume</Button>
                <Button variant="outline" disabled={disabled || engine.killSwitch.on || engine.flatten.on} onClick={() => openConfirm({ mode, command: "flatten" })}>Flatten</Button>
              </>}
            </div>
            {engine && <nav className="flex flex-wrap gap-1 border-t pt-2" aria-label={`${LABEL[mode]} journals`}>
              {JOURNALS.map(journal => <Button size="sm" variant="ghost" key={journal}
                aria-pressed={selection?.mode === mode && selection.journal === journal} onClick={() => select({ mode, journal })}>{journal}</Button>)}
            </nav>}
          </CardContent>
        </Card>;
      })}
    </div>
    {plans && <section aria-labelledby="ibkr-plans-heading" className="space-y-3">
      <h2 id="ibkr-plans-heading" className="text-base font-semibold">IBKR Live · Session plans</h2>
      {aiPausedFor && <p className="text-sm text-muted-foreground" role="status">Session planner paused · {pauseReason(aiPausedFor)}</p>}
      {lastLoopError && <div className="text-sm [overflow-wrap:anywhere]" role="status">
        <p>Last engine error: {lastLoopError.summary}</p>
        <p className="text-muted-foreground">{asTime(lastLoopError.at)}{lastLoopError.detail && <> · {lastLoopError.detail}</>}</p>
      </div>}
      {(["uk", "us"] as const).map(market => <PlanCard key={market} label={`${market.toUpperCase()} session`}
        plan={plans[market]} review={plans.liveReview?.[market]} busy={busy.live !== 0 || Boolean(readFailure)}
        approve={(market, id) => { void run("live", "plan-approval", { market, id }); }} />)}
    </section>}
    {real && <section aria-labelledby="approval-heading" className="space-y-3">
      <h2 id="approval-heading" className="text-base font-semibold">IBKR Live · First-ten approvals</h2>
      <p className="text-muted-foreground">{real.approvalsLeft} of the first 10 recorded orders still require approval.</p>
      {real.approvals.length ? <Table headers={["Stock", "Decision", "Value", "Size / limit", "Expires", "Answer"]}>
        {real.approvals.map(approval => <tr key={approval.id}>
          <td>{approval.symbol}</td><td>{approval.kind === "buy" ? "Buy" : `Close position ${approval.positionId}`}
            {approval.decision && <div className="break-all text-xs text-muted-foreground">{approval.decision}</div>}</td>
          <td>{money(approval.costCents)}</td><td>{approval.units ?? "—"} / {approval.limitRate ?? "—"}</td><td>{asTime(approval.expiresAt)}</td>
          <td>{approval.token ? <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy.live !== 0 || Boolean(readFailure)} onClick={() => { void run("live", "approval", { id: approval.id, token: approval.token, approve: true }); }}>Approve</Button>
            <Button size="sm" variant="outline" disabled={busy.live !== 0 || Boolean(readFailure)} onClick={() => { void run("live", "approval", { id: approval.id, token: approval.token, approve: false }); }}>Decline</Button>
          </div> : approval.state}</td>
        </tr>)}
      </Table> : <p>No order is waiting for approval.</p>}
      {real.recentApprovals.some(approval => approval.state !== "waiting") && <ul className="text-muted-foreground" aria-label="Recent approval answers">
        {real.recentApprovals.filter(approval => approval.state !== "waiting").map(approval => <li key={approval.id}>{approval.symbol} · {approval.kind} · {approval.state}</li>)}
      </ul>}
    </section>}
    {selection && selected && <section aria-labelledby="journal-heading" className="space-y-3 border-t pt-4">
      <h2 id="journal-heading" className="text-base font-semibold">{LABEL[selection.mode]} · {selection.journal}</h2>
      <JournalRows {...selection} engine={selected} />
    </section>}
    {confirm && <Dialog open onOpenChange={open => { if (!open) setConfirm(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{confirm.command === "resume" ? "Resume" : confirm.command === "flatten" ? "Flatten" : "Arm recorded"} {LABEL[confirm.mode]}?</DialogTitle>
          <DialogDescription>{confirm.command === "resume" ? "This turns off this engine’s HALT switch and Flatten mode. A HALT file still keeps orders stopped."
            : confirm.command === "flatten" ? confirm.mode === "paper" ? "This records Flatten mode for Paper until you resume. Paper will not send a close."
              : "Flatten blocks buys until you resume. Only positions opened by this engine can close, and Live closes may need approval."
            : "This enables simulated order writes for the recorded Live engine only. Nothing is sent to Interactive Brokers."}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={async event => {
          event.preventDefault();
          if (busy[confirm.mode] === 0 && (requiredWord === null || word === requiredWord) &&
              await run(confirm.mode, confirm.command, { confirm: word })) setConfirm(null);
        }}>
          {requiredWord && <label className="block space-y-1"> <span>Type {requiredWord} to confirm</span>
            <Input value={word} onChange={event => setWord(event.target.value)} autoComplete="off" /></label>}
          {failure?.mode === confirm.mode && <p role="alert">{failure.message}</p>}
          <DialogFooter><Button type="button" variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
            <Button type="submit" variant={confirm.command === "flatten" ? "destructive" : "default"}
              disabled={busy[confirm.mode] !== 0 || (requiredWord !== null && word !== requiredWord)}>
              {confirm.command === "resume" ? "Resume" : confirm.command === "flatten" ? "Flatten" : "Arm and start"}
            </Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<IbkrPanel />);
