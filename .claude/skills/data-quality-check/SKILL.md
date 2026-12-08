---
name: data-quality-check
description: Check a dataset, a market export or a research write-up for price scale errors, bad prints, date and weekday mismatches, ticker notation slips and unit confusion before it feeds a lab trial or reaches the operator. Use in the research worktree before `npm run lab -- import` or when reading a weekly research run. Advisory only; it changes no file.
---

# Data quality check

An offline checklist. The lab already refuses some faults on import (`src/lab/data.ts`: gaps over 7
days, jumps over 10 sigma not matched by a known event, survivors-only data); this list catches what a
script does not see. Every finding is advisory: flag it for the operator rather than editing data.

Adapted from the data-quality-checker skill in tradermonty/claude-trading-skills (MIT); see
`../THIRD_PARTY_NOTICES.md`.

## Before a dataset is imported

1. **Price scale.** Compare each stock's close with a known reference for one date. A price off by
   100 (pence against pounds for `.L` stocks) or by a split ratio is a scale error, not a move.
2. **Adjustment.** Are splits and dividends adjusted across the whole history? Look at the dates of
   known splits, such as NVIDIA's ten-for-one in June 2024: an unadjusted series jumps there.
3. **Bad prints.** Look for a bar whose high or low sits far outside its neighbours with ordinary
   volume, and for repeated identical volumes on consecutive days.
4. **Calendar.** Every bar date a trading day for its market; no weekend dates; holiday bars such as
   US Thanksgiving extended hours noted rather than counted as a full session.
5. **Delisted stocks.** The universe file lists delisted stocks with their last trading date; a
   dataset with none sees only survivors and the lab will refuse to approve from it.
6. **Coverage.** At least ten calendar years for every stock a trial depends on.

## Before a research write-up reaches the operator

1. **Dates and weekdays.** Each written date matches its weekday (2 December 2026 is a Wednesday).
2. **Ticker notation.** Exchange suffixes as the venue writes them (`BARC.L`, not `BARC LN`); no ticker
   confused with a similar one.
3. **Units.** Basis points and percent not mixed in one figure; money in the currency the venue
   reports, with GBX and GBP kept apart.
4. **Totals.** Allocation tables add up to 100%; counts in the summary match the rows below them.
5. **Citations.** Every `[eN]` in the write-up names an entry in the run's evidence list, and the
   sources list under it names the filing or dataset behind each number.