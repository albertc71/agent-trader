import * as React from "react";
import { createRoot } from "react-dom/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SAXO_AUTHORIZE, SAXO_MODES, type SaxoMode } from "../saxo-requests";
import type { SaxoCard } from "../saxo-worker";
import { renderSaxoDisclaimer, type DisclaimerDecision } from "../../../src/loop/saxo-disclaimer-view.ts";
import type { DisclaimerNotice } from "../../../src/broker/adapters/saxo/disclaimer-review.ts";
import { asTime, JOURNALS, JournalRows, Table, type Journal } from "./engine-journal";

const LABEL = { sim: "Saxo Sim", live: "Saxo Live" } as const;
type Snapshot = Record<SaxoMode, SaxoCard>;
type Confirm = { mode: SaxoMode; command: "resume" | "flatten" | "start" | "confirm-feed" };
const receipt = (error: unknown) => error instanceof Error ? error.message : String(error);
const money = (cents: number) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "USD", currencyDisplay: "code" }).format(cents / 100);

function DisclaimerModal({ notice, engine, decide, receipt, closed }: { notice: DisclaimerNotice; engine: string; decide: React.RefObject<DisclaimerDecision>; receipt(message: string): void; closed(): void }) {
  const root = React.useRef<HTMLDivElement>(null);
  const onClosed = React.useRef(closed);
  onClosed.current = closed;
  React.useEffect(() => {
    const target = root.current!;
    renderSaxoDisclaimer(target, notice, engine, (action, input) => decide.current(action, input), receipt, () => onClosed.current());
    return () => { target.replaceChildren(); };
  }, [notice, engine, decide, receipt]);
  return <div ref={root} />;
}

function SaxoSessionDetails({ engine, recorded, busy, signIn }: { engine: NonNullable<SaxoCard["engine"]>; recorded: boolean; busy: boolean; signIn(): void }) {
  const { session } = engine;
  const time = (value: number | null) => value === null ? "—" : asTime(new Date(value).toISOString());
  return <>
    {session.status !== "active" && <Alert variant="warning"><AlertTitle>Sign in to Saxo UK</AlertTitle>
      <AlertDescription>
        <p>{session.reason === "refresh-expired" || session.status === "expired" ? "Session expired."
          : session.status === "unconfirmed" ? "Account and order journal are not confirmed."
          : session.status === "signed-out" ? "No session is signed in." : "The session is paused."} New orders are held; resting stops stay at Saxo.</p>
        <Button size="sm" className="mt-2" disabled={busy || session.signingIn} onClick={signIn}>{session.signingIn ? "Waiting for browser sign-in" : recorded ? "Replay browser sign-in" : "Open browser to sign in"}</Button>
      </AlertDescription></Alert>}
    {session.status === "active" && !recorded && <Button size="sm" className="self-start" disabled={busy || session.signingIn} onClick={signIn}>
      {session.signingIn ? "Waiting for browser sign-in" : "Open browser to sign in again"}
    </Button>}
    {session.reason === "delayed-quotes" && <Alert variant="warning"><AlertTitle>Delayed Saxo quotes</AlertTitle>
      <AlertDescription>Fresh quotes are required for Live buys. Check market-data access before signing in again.</AlertDescription></Alert>}
    {session.reason === "read-only" && <Alert variant="destructive"><AlertTitle>Saxo app is read only (403)</AlertTitle>
      <AlertDescription>Saxo has not enabled this application for trading. New orders are held.</AlertDescription></Alert>}
    <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <dt>Access expires</dt><dd>{time(session.accessExpiresAt)}</dd>
      <dt>Refresh token expires</dt><dd>{time(session.refreshExpiresAt)}</dd>
      <dt>Token refresh</dt><dd>{session.refreshing ? "In progress" : session.nextRefreshAt === null ? "Not scheduled" : `Scheduled ${time(session.nextRefreshAt)}`}</dd>
    </dl>
    <p className="text-xs text-muted-foreground">Weekly reminder: sign in to Saxo UK before Monday trading.
      {session.lastWeeklyNoticeOn && <> Last reminder: {session.lastWeeklyNoticeOn}.</>}</p>
  </>;
}

function SaxoPanel() {
  const [snapshot, setSnapshot] = React.useState<Snapshot | null>(null);
  const [selection, select] = React.useState<{ mode: SaxoMode; journal: Journal } | null>(null);
  const [confirm, setConfirm] = React.useState<Confirm | null>(null);
  const [word, setWord] = React.useState("");
  const [failure, setFailure] = React.useState<{ mode: SaxoMode; message: string } | null>(null);
  const [readFailure, setReadFailure] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<Record<SaxoMode, number>>({ sim: 0, live: 0 });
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
        const next = await window.traderRequest("saxo.state") as Snapshot;
        if (alive && epoch === requestCount.current) { setSnapshot(next); setReadFailure(null); }
      } catch (error) {
        if (alive && epoch === requestCount.current) setReadFailure(receipt(error));
      } finally { reading = false; }
    };
    void read();
    const timer = setInterval(() => { void read(); }, 2_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  async function run(mode: SaxoMode, command: string, extra?: Record<string, unknown>, propagate = false) {
    requestCount.current += 1;
    changing.current += 1;
    setBusy(old => ({ ...old, [mode]: old[mode] + 1 }));
    setFailure(null);
    try {
      const next = (command === "sign-in"
        ? await window.traderRequest("saxo.sign-in", { mode, endpoint: SAXO_AUTHORIZE[mode] })
        : await window.traderRequest("saxo.action", { ...extra, mode, command })) as Snapshot;
      // Responses from the other engine must not replace its newer card while actions overlap.
      setSnapshot(old => old ? { ...old, [mode]: next[mode] } : next);
      setReadFailure(null);
      return true;
    } catch (error) {
      if (propagate) throw error;
      setFailure({ mode, message: `${LABEL[mode]}: ${receipt(error)}` });
      return false;
    } finally {
      changing.current -= 1;
      setBusy(old => ({ ...old, [mode]: old[mode] - 1 }));
    }
  }

  const openConfirm = (target: Confirm) => { setFailure(null); setWord(""); setConfirm(target); };
  const requiredWord = confirm?.command === "resume" ? "RESUME" : confirm?.command === "start" ? "ARM RECORDED LIVE" : confirm?.command === "confirm-feed" ? "PERMIT FEED" : null;
  const selected = selection && snapshot?.[selection.mode].engine;
  const real = snapshot?.live.engine?.real;
  const [review, setReview] = React.useState<{ mode: SaxoMode; notice: DisclaimerNotice } | null>(null);
  const [reviewReceipt, setReviewReceipt] = React.useState("");
  const decide = React.useRef<DisclaimerDecision>(() => Promise.resolve());
  decide.current = async (action, input) => {
    if (!review) return;
    await run(review.mode, `${action}-disclaimer`, input, true);
  };

  return <main className="mx-auto flex max-w-6xl flex-col gap-5 p-6 text-sm">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-xl font-semibold">Saxo UK engines</h1>
        <p className="mt-1 text-muted-foreground">{snapshot?.live.recorded ? "Start either engine with recorded Saxo answers. No account, key or broker connection is used." : "Sign in to your configured Saxo engine. Saxo order writes remain held."}</p></div>
      <Badge variant="secondary">{snapshot?.live.recorded ? "Recorded Saxo only" : "Order writes held"}</Badge>
    </header>
    {readFailure && <Alert variant="destructive"><AlertTitle>Engine status is unavailable</AlertTitle><AlertDescription>{readFailure}</AlertDescription></Alert>}
    {failure && <Alert variant="destructive"><AlertTitle>Action refused</AlertTitle><AlertDescription>{failure.message}</AlertDescription></Alert>}
    <div className="grid gap-4 md:grid-cols-2">
      {SAXO_MODES.map(mode => {
        const card = snapshot?.[mode];
        const engine = card?.engine;
        const disabled = busy[mode] !== 0 || Boolean(readFailure);
        return <Card role="region" aria-labelledby={`${mode}-heading`} key={mode}>
          <CardHeader>
            <h2 id={`${mode}-heading`} className="text-base font-semibold">{LABEL[mode]}</h2>
            <p className="text-muted-foreground">{mode === "sim" ? "Review the Saxo practice engine and its orders." : card?.recorded ? "Simulates the Real caps. Recorded orders are held unless armed." : "Uses the Saxo Live caps. Broker order writes remain held."}</p>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-2" aria-label={`${LABEL[mode]} status`}>
              <Badge variant="outline">{!card ? "Loading" : !engine ? "Stopped" : engine.session.status === "active" ? card.recorded ? "Recorded session confirmed" : "Session confirmed" : "Session unconfirmed"}</Badge>
              {mode === "live" && <Badge variant="secondary">{engine?.real?.accountMode === "general" ? "Cash only" : "ISA · Cash only"}</Badge>}
              {engine?.real && <Badge variant="outline">{engine.real.ordersArmed ? "Recorded orders armed" : "Orders held"}</Badge>}
              {engine?.killSwitch.on && <Badge variant="destructive">HALT on</Badge>}
              {engine?.flatten.on && <Badge variant="secondary">Flatten requested</Badge>}
            </div>
            {engine && <SaxoSessionDetails engine={engine} recorded={card.recorded} busy={disabled} signIn={() => { void run(mode, "sign-in"); }} />}
            {engine && !card.recorded && !engine.feedPermitted && <Alert variant="warning"><AlertTitle>Market-data permission required</AlertTitle>
              <AlertDescription>Automated quotes and bars are held for this account.<Button size="sm" className="mt-2 self-start"
                disabled={disabled} onClick={() => openConfirm({ mode, command: "confirm-feed" })}>Confirm feed permission</Button></AlertDescription></Alert>}
            {engine && engine.disclaimers.length > 0 && <Alert variant="warning"><AlertTitle>Saxo pre-trade disclaimers</AlertTitle>
              <AlertDescription><ul className="space-y-2">{engine.disclaimers.map(notice => <li key={notice.id}>
                <Button variant="outline" size="sm" disabled={disabled} onClick={() => setReview({ mode, notice })}>Review {notice.title}</Button>
              </li>)}</ul></AlertDescription></Alert>}
            {engine?.status.lastError && <p role="status" className="text-muted-foreground">{engine.status.lastError}</p>}
            {card && !card.available && !engine && <p className="text-muted-foreground">{card.recorded ? "No recording configured for this engine." : "No Saxo account configured for this engine."}</p>}
            <div className="flex flex-wrap gap-2">
              {!engine ? <>
                <Button disabled={!card?.available || disabled} onClick={() => { void run(mode, "start"); }}>Start {mode === "live" ? "held" : "Sim"}</Button>
                {mode === "live" && card?.recorded && <Button variant="outline" disabled={!card?.available || disabled} onClick={() => openConfirm({ mode, command: "start" })}>Arm recorded Live</Button>}
              </> : <>
                <Button variant="destructive" disabled={engine.killSwitch.on} onClick={() => { void run(mode, "halt"); }}>HALT</Button>
                <Button variant="outline" disabled={disabled || (!engine.killSwitch.on && !engine.flatten.on)} onClick={() => openConfirm({ mode, command: "resume" })}>Resume</Button>
                <Button variant="outline" disabled={disabled || !engine.feedPermitted || engine.killSwitch.on || engine.flatten.on} onClick={() => openConfirm({ mode, command: "flatten" })}>Flatten</Button>
              </>}
            </div>
            {engine && <Button variant="outline" size="sm" className="self-start" onClick={() => {
              void window.traderRequest("saxo.dashboard", mode).catch(error => setFailure({ mode, message: receipt(error) }));
            }}>Local approval dashboard</Button>}
            {engine && <nav className="flex flex-wrap gap-1 border-t pt-2" aria-label={`${LABEL[mode]} journals`}>
              {JOURNALS.map(journal => <Button size="sm" variant="ghost" key={journal}
                aria-pressed={selection?.mode === mode && selection.journal === journal} onClick={() => select({ mode, journal })}>{journal}</Button>)}
            </nav>}
          </CardContent>
        </Card>;
      })}
    </div>
    {reviewReceipt && <p role="status">{reviewReceipt}</p>}
    {review && <DisclaimerModal key={review.notice.id} notice={review.notice} decide={decide} receipt={setReviewReceipt}
      engine={`${LABEL[review.mode]}${snapshot?.[review.mode].recorded ? " · Recorded replay" : ""}`}
      closed={() => setReview(current => current?.notice.id === review.notice.id ? null : current)} />}
    {real && <section aria-labelledby="approval-heading" className="space-y-3">
      <h2 id="approval-heading" className="text-base font-semibold">Saxo Live · First-ten approvals</h2>
      <p className="text-muted-foreground">{real.approvalsLeft} of the first 10 {snapshot?.live.recorded ? "recorded " : ""}orders still require approval.</p>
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
          <DialogTitle>{confirm.command === "resume" ? "Resume" : confirm.command === "flatten" ? "Flatten" : confirm.command === "confirm-feed" ? "Confirm feed permission for" : "Arm recorded"} {LABEL[confirm.mode]}?</DialogTitle>
          <DialogDescription>{confirm.command === "resume" ? "This turns off this engine’s HALT switch and Flatten mode. A HALT file still keeps orders stopped."
            : confirm.command === "flatten" ? confirm.mode === "sim"
              ? `Flatten blocks buys and requests cancellation of the app’s resting orders and closure of every Sim position. ${snapshot?.sim.recorded ? "Replay affects only recorded positions." : "Broker order writes are held."}`
              : `Flatten blocks buys and requests closure only of positions opened by this engine. ${snapshot?.live.recorded ? "Replay closes may require approval." : "Broker order writes are held."}`
            : confirm.command === "confirm-feed" ? "Confirm only if Saxo permits automated use for this account and you have any written permission the supplier or exchange requires. This is not permission to trade or share data with a model."
            : "This enables simulated order writes for the recorded Live engine only. Nothing is sent to Saxo."}</DialogDescription>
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
              {confirm.command === "resume" ? "Resume" : confirm.command === "flatten" ? "Flatten" : confirm.command === "confirm-feed" ? "Confirm permission" : "Arm and start"}
            </Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<SaxoPanel />);
