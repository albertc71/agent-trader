---
name: edge-strategy-review
description: Review a research hypothesis, its strategy template or a lab trial for edge plausibility, overfitting risk, sample size, exits and regime dependency before anyone approves it. Use in the research worktree when a weekly research run, a journal record or a template file needs a second look. Advisory only; it changes no file.
---

# Edge strategy review

An offline checklist for a person or an agent reading the research plane's output. It adds judgment
on top of the deterministic checks in `src/research/review.ts` and the lab's gates in
`src/lab/gates.ts`; it never replaces them and never approves anything. Approval stays the operator's
signed act (`npm run lab -- approve`), and promotion the operator's signed act on the ladder
(`npm run lab -- promote`).

Adapted from the edge-strategy-reviewer criteria in tradermonty/claude-trading-skills (MIT); see
`../THIRD_PARTY_NOTICES.md`.

## Where to look

- The run record: `research/runs/<ISO week>.json` (`npm run research -- status`).
- The trial: the journal record it names, under `journal/` (`npm run lab -- registry` lists approved ones).
- The evidence: each `[eN]` citation in a thesis names one entry of the run's evidence list.

## Checklist

Answer each with pass, warn or fail and one line of reason. Any fail means the hypothesis goes back
to research, not forward to approval.

1. **Edge plausibility.** Does the thesis name a cause a market participant would recognise - insider
   buying before news, post-event drift, a volatility regime - and cite the evidence for each claim?
   Fail when a claim carries no `[eN]`, or an `[eN]` points at nothing in the run's evidence.
2. **Evidence holds up.** Open each cited Form 4 cluster or 8-K. Fail when the cited filing does not
   say what the thesis claims, when a cluster counts an amended filing twice, or when the purchases
   are 10b5-1 plan trades.
3. **Overfitting risk.** Count the settings the template varies (at most three) and look for oddly
   precise values such as a 1.37 ATR stop. Warn when the chosen combination sits on a lone peak of the
   grid rather than a plateau; the lab's plateau gate result says which.
4. **Sample adequacy.** At least 100 round trips across the whole dataset, and enough in the held-out
   30% to read a Sharpe. Warn when most trades come from one stock or one year.
5. **Exit calibration.** Every combination's target at least 1.5 stops away; stops scaled by ATR, not
   fixed percentages that sit inside one day's range.
6. **Regime dependency.** Does the result survive both trending and falling markets in the walk-forward
   windows? Warn when one window carries most of the return.
7. **Costs.** The trial must pass with costs doubled. Check the venue cost model it used names every
   leg - spread, statutory tax such as UK stamp duty, FX - and no leg was assumed without a note.
8. **Invalidation.** Is there an observation that would show the edge is gone, specific enough to
   check weekly? Warn when it is vague.
9. **Trial count.** Read `n_trials_to_date` in the journal record. Warn when the deflated Sharpe gate
   passed only narrowly at that count.

## Drift audit (weekly, for strategies on the ladder)

1. Run `npm run lab -- ladder` and note each strategy's stage.
2. Run `npm run lab -- drift --dataset <folder>` after the week's bars are exported; it can only lower
   a stage.
3. For each strategy, read `npm run lab -- parity <strategy id> --dataset <folder>` and look for a
   pattern behind out-of-tolerance days: one stock, one weekday, fills far from the backtest's prices.
4. Write findings in plain words for the operator. Never edit `registry/` or `journal/` files by hand;
   the guard hook refuses it, and a hand edit breaks their signatures and chains.