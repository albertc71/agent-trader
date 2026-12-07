import type { Snapshot } from '../market/snapshot.ts';
import { emptyUsage, MAX_POSITION_SHARE_PCT, parseSessionPlan } from './schema.ts';
import type { EntryCondition, PlanTrigger, SessionPlan } from './schema.ts';
import type { Rating } from '../risk/config.ts';
import type { LlmPlannerMode } from './config.ts';

export interface JevSignal {
  symbol: string;
  entryMatch: number | null;
  contradicts?: number;
  promotional?: number;
  note?: string;
}

function pickEntryCondition(snapshot: Snapshot): EntryCondition {
  const b = snapshot.buckets;
  const ind = snapshot.indicators;
  if (!b) return 'none';
  if (b.priorHigh === 'above prior-day high' || b.priorHigh === 'just below prior-day high') {
    return 'breakout_above_prior_high';
  }
  if (ind?.minutesSinceOpen !== null && ind?.minutesSinceOpen !== undefined && ind.minutesSinceOpen >= 30 && b.gap.startsWith('gap up holding after 30 minutes')) {
    return 'gap_holding_after_30_minutes';
  }
  if (b.average20 === 'near 20-day average') {
    return 'pullback_to_20_avg';
  }
  return 'none';
}

export function buildJevFallbackPlan(input: {
  date: string;
  market: 'uk' | 'us';
  generatedAt: string;
  trigger: PlanTrigger;
  fallbackFrom?: LlmPlannerMode;
  snapshots: Snapshot[];
  jevSignals?: Record<string, JevSignal>;
  allowBuys?: boolean;
  reason?: string;
}): SessionPlan {
  const allowBuys = input.allowBuys ?? false;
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
      // jevFallbackCanPermitBuys alone lets a fallback plan permit buys; a plan-time Jev signal, when
      // given, must also agree, but never permits a buy on its own.
      allowBuys && (jev?.entryMatch == null || jev.entryMatch >= 0.8)
    ) {
      rating = 'Overweight';
      conviction = jev?.entryMatch != null
        ? Math.min(0.6, Math.max(0.25, jev.entryMatch - 0.25))
        : 0.4;
      positionSharePct = Math.min(MAX_POSITION_SHARE_PCT, 2.5);
      thesis = jev?.entryMatch != null
        ? `Jev-only fallback: ${b.trend}, ${b.priorHigh}, entry_match ${jev.entryMatch.toFixed(2)}.`
        : `Jev-only chart setup (${entryCondition}): ${b.trend}; order-time Jev entry_match and risk gates still apply.`;
      invalidation = ind.priorLow !== null
        ? `Break below prior-day low (${ind.priorLow.toFixed(2)}) or 20-day average.`
        : 'Break below 20-day average or entry_match dropping below 0.5.';
    } else if (b.trend === '20-day average at or below 50-day average' && b.dayMove === 'down sharply on the day') {
      rating = 'Underweight';
      conviction = -0.4;
      thesis = `Jev-only fallback: ${b.trend} with ${b.dayMove}.`;
      noTradeReasons.push(`${snap.symbol}: downtrend with sharp daily drop`);
    } else {
      const chartAligned = b.trend === '20-day average above 50-day average' && entryCondition !== 'none';
      noTradeReasons.push(
        !chartAligned ? `${snap.symbol}: chart buckets do not align for a buy`
          : !allowBuys ? `${snap.symbol}: jevFallbackCanPermitBuys is off, so the fallback plan permits no buys`
          : `${snap.symbol}: Jev entry_match ${jev!.entryMatch!.toFixed(2)} is under 0.8`,
      );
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
