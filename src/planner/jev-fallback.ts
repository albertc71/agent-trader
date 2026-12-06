import type { Snapshot } from '../market/snapshot.ts';
import { emptyUsage, MAX_POSITION_SHARE_PCT, parseSessionPlan } from './schema.ts';
import type { EntryCondition, PlanTrigger, SessionPlan } from './schema.ts';
import type { Rating } from '../risk/config.ts';

export interface JevSignal {
  symbol: string;
  entryMatch: number | null;
  contradicts?: number;
  promotional?: number;
  note?: string;
}

function pickEntryCondition(snapshot: Snapshot): EntryCondition {
  const b = snapshot.buckets;
  if (!b) return 'none';
  if (b.priorHigh === 'above prior-day high' || b.priorHigh === 'just below prior-day high') {
    return 'breakout_above_prior_high';
  }
  if (b.gap.startsWith('gap up') && !b.gap.includes('filled')) {
    return 'gap_and_hold_above_prior_close';
  }
  if (b.average20 === 'near 20-day average') {
    return 'pullback_to_20_avg';
  }
  if (b.average50 === 'near 50-day average') {
    return 'pullback_to_50_avg';
  }
  if (b.priorLow === 'just above prior-day low') {
    return 'rebound_from_prior_low';
  }
  if (b.trend === '20-day average above 50-day average' && b.average20 === 'above 20-day average') {
    return 'trend_continuation_above_averages';
  }
  return 'none';
}

export function buildJevFallbackPlan(input: {
  date: string;
  market: 'uk' | 'us';
  generatedAt: string;
  trigger: PlanTrigger;
  fallbackFrom?: 'claude-cli' | 'claude-api';
  snapshots: Snapshot[];
  jevSignals?: Record<string, JevSignal>;
  reason?: string;
}): SessionPlan {
  const noTradeReasons: string[] = [];
  if (input.reason) noTradeReasons.push(input.reason);
  const stocks: Record<string, unknown> = {};
  const symbols: string[] = [];

  for (const snap of input.snapshots) {
    symbols.push(snap.symbol);
    const jev = input.jevSignals?.[snap.symbol];
    const b = snap.buckets;
    const ind = snap.indicators;
    const entryCondition = pickEntryCondition(snap);

    let rating: Rating = 'Hold';
    let conviction = 0;
    let positionSharePct = 0;
    let thesis = `${snap.symbol} held in jev-only fallback with no actionable setup.`;
    let invalidation = 'Close below prior-day low or fresh contradicting news.';

    if (!b || !ind || ind.price === null || b.quote === 'no quote') {
      noTradeReasons.push(`${snap.symbol}: missing or incomplete market snapshot`);
    } else if ((jev?.contradicts ?? 0) >= 0.7 || (jev?.promotional ?? 0) >= 0.7) {
      rating = 'Hold';
      conviction = -0.2;
      thesis = `${snap.symbol} held due to elevated Jev contradicting or promotional news score.`;
      noTradeReasons.push(`${snap.symbol}: blocked by Jev news risk score`);
    } else if (
      b.trend === '20-day average above 50-day average' &&
      entryCondition !== 'none' &&
      (jev?.entryMatch ?? 0) >= 0.8
    ) {
      rating = 'Overweight';
      conviction = Math.min(0.6, Math.max(0.25, (jev?.entryMatch ?? 0.8) - 0.25));
      positionSharePct = Math.min(MAX_POSITION_SHARE_PCT, 2.5);
      thesis = `Jev-only fallback: ${b.trend}, ${b.priorHigh}, entry_match ${jev?.entryMatch?.toFixed(2)}.`;
      invalidation = ind.priorLow !== null
        ? `Break below prior-day low (${ind.priorLow.toFixed(2)}) or 20-day average.`
        : 'Break below 20-day average or entry_match dropping below 0.5.';
    } else if (b.trend === '20-day average at or below 50-day average' && b.dayMove === 'down sharply on the day') {
      rating = 'Underweight';
      conviction = -0.4;
      thesis = `Jev-only fallback: ${b.trend} with ${b.dayMove}.`;
      noTradeReasons.push(`${snap.symbol}: downtrend with sharp daily drop`);
    } else {
      noTradeReasons.push(`${snap.symbol}: chart buckets and Jev signal do not align for a buy`);
    }

    stocks[snap.symbol] = {
      symbol: snap.symbol,
      rating,
      conviction,
      thesis,
      entryCondition,
      invalidation,
      positionSharePct,
    };
  }

  const marketView = input.fallbackFrom
    ? `Jev-only fallback (${input.fallbackFrom} unavailable) for ${input.market.toUpperCase()} session on ${input.date}.`
    : `Jev-only session plan for ${input.market.toUpperCase()} on ${input.date}.`;

  return parseSessionPlan(
    { marketView, noTradeReasons, stocks },
    {
      date: input.date,
      market: input.market,
      generatedAt: input.generatedAt,
      trigger: input.trigger,
      mode: 'jev-only',
      fallbackFrom: input.fallbackFrom,
      symbols,
      usage: emptyUsage(),
    },
  );
}
