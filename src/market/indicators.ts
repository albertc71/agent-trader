import type { Candle } from '../broker/adapter.ts';
import { latestAtr } from '../lab/indicators.ts';
import { REGULAR_SESSION, tradingHours } from './calendar.ts';
import type { Market } from '../watchlist.ts';
import type { Observation, StoredCandle } from './store.ts';

// Numbers worked out in code from eToro candles, because Jev reads numbers and dates poorly.
//
// Daily bars are dated by eToro at midnight UTC of their session, so a daily bar dated today is the
// session in progress and every earlier bar given is taken as complete: the market snapshot passes
// only earlier days read once they had ended (snapshot.ts). eToro's US 5-minute bars run almost round
// the clock (extended hours), while the open, the gap and volume mean the exchange's regular session,
// so intraday figures use only 5-minute bars inside each exchange's hours for that day (calendar.ts),
// in its own time zone: on an early close the session ends at 13:00 New York or 12:30 London and counts
// as a whole session of those hours, and on a day the exchange does not open no 5-minute bar counts.
// eToro's US daily volumes repeat across days and disagree with the 5-minute bars (read on 5 Dec
// 2026), so volume is measured from regular-session 5-minute bars, which the store keeps collecting;
// until it holds MIN_VOLUME_DAYS earlier sessions, the ratio is unknown, and the bucket for Jev stays
// unknown until it holds VOLUME_DAYS.

export const VOLUME_DAYS = 20;
export const MIN_VOLUME_DAYS = 3;

export interface Indicators {
  price: number | null;
  priorHigh: number | null;
  priorLow: number | null;
  priorClose: number | null;
  average20: number | null;
  average50: number | null;
  atr14: number | null;
  dayMovePct: number | null;
  dayMoveAtr: number | null;
  sessionToday: boolean;
  sessionOpen: number | null;
  // Every 5-minute slot of today's session that has ended is stored, read after it ended.
  sessionComplete: boolean;
  sessionLow: number | null;
  sessionHigh: number | null;
  gapAtr: number | null;
  minutesSinceOpen: number | null;
  // Regular-session volume today so far, and the average of whole regular sessions over up to the
  // last 20 earlier sessions the store holds (volumeDays of them).
  volumeToday: number | null;
  averageVolume20: number | null;
  volumeDays: number;
  // Today's volume against what earlier sessions had traded by the same time of day.
  volumeRatio: number | null;
  completedDays: number;
}

export interface IndicatorInput {
  market: Market;
  daily: readonly Candle[];
  // Each bar with the moment its version was read, which says whether it had finished by then.
  fiveMinute: readonly StoredCandle[];
  // The newest quote: its last trade, or its bid-ask midpoint, the moment it stands for, and whether
  // its price is a trade.
  quote: Observation | null;
  // Every quote observed recently, newest or not: each trade inside today's regular session counts in
  // the session's low and high, even in a slot whose bar is missing. A midpoint does not.
  observations?: readonly Observation[];
  now: Date;
}

const BAR_MS = 5 * 60_000;
// The longest a market goes between sessions is 5 days: London's Christmas and Boxing Day falling on
// a weekend move to Monday and Tuesday, so Friday's bar precedes Wednesday's session. One more day
// is slack.
const MAX_PRIOR_GAP_DAYS = 6;
// A day the exchange does not open is an empty session: no minute falls inside it and no slot ends.
const NO_SESSION = Object.freeze({ open: 0, close: 0 });
const day = (value: string) => new Date(value).toISOString().slice(0, 10);
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const sum = (candles: readonly Candle[]) => candles.reduce((total, candle) => total + candle.volume!, 0);

const HOUR_MS = 3_600_000;
interface LocalTime { date: string; minute: number }
const clocks = new Map<string, { format: Intl.DateTimeFormat; hours: Map<number, LocalTime> }>();

function readClock(format: Intl.DateTimeFormat, ms: number): LocalTime {
  const parts = Object.fromEntries(format.formatToParts(ms).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function localTime(time: Date | string, zone: string): LocalTime {
  let clock = clocks.get(zone);
  if (!clock) {
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    clock = { format, hours: new Map() };
    clocks.set(zone, clock);
  }
  const ms = typeof time === 'string' ? Date.parse(time) : time.getTime();
  // Since 1970 New York and London have whole-minute offsets that change only on whole UTC
  // hours. Local midnight also falls on a UTC hour, so the local date holds for the entire hour.
  if (ms < 0 || (zone !== REGULAR_SESSION.US.zone && zone !== REGULAR_SESSION.UK.zone)) return readClock(clock.format, ms);
  const hour = Math.floor(ms / HOUR_MS) * HOUR_MS;
  let start = clock.hours.get(hour);
  if (!start) {
    start = readClock(clock.format, hour);
    // Keep over a decade of history without growing indefinitely in a running poller.
    if (clock.hours.size >= 100_000) clock.hours.clear();
    clock.hours.set(hour, start);
  }
  return { date: start.date, minute: start.minute + Math.floor((ms - hour) / 60_000) };
}

function lastMean(values: readonly (number | null)[], count: number): number | null {
  if (values.length < count) return null;
  const window = values.slice(-count);
  return window.every(value => typeof value === 'number' && Number.isFinite(value)) ? mean(window as number[]) : null;
}

export function computeIndicators({ market, daily, fiveMinute, quote, observations = [], now }: IndicatorInput): Indicators {
  const { zone } = REGULAR_SESSION[market];
  const hoursOn = (date: string) => tradingHours(market, date) ?? NO_SESSION;
  const local = localTime(now, zone);
  const today = local.date;
  const hours = hoursOn(today);
  const sorted = [...daily].sort((a, b) => Date.parse(a.fromDate) - Date.parse(b.fromDate));
  // A feed can already include tomorrow's UTC label before local midnight. Only earlier labels are
  // finished, and today's bar can be present without being last.
  const lastFinished = sorted.findLastIndex(bar => day(bar.fromDate) < today);
  const finishedBars = sorted.slice(0, lastFinished + 1);
  const current = sorted.slice(lastFinished + 1).findLast(bar => day(bar.fromDate) === today) ?? null;
  // A daily history whose newest finished bar is more than MAX_PRIOR_GAP_DAYS before today has
  // stopped updating: its prior day, averages and ATR describe an older market, so they are unknown.
  const newestFinished = finishedBars.length > 0 ? finishedBars[finishedBars.length - 1] : null;
  const stale = newestFinished !== null && Date.parse(today) - Date.parse(day(newestFinished.fromDate)) > MAX_PRIOR_GAP_DAYS * 86_400_000;
  const complete = stale ? [] : finishedBars;
  const prior = complete.length > 0 ? complete[complete.length - 1] : null;

  // 5-minute bars inside their day's hours, grouped by the exchange's local date, oldest first.
  const sessions = new Map<string, { minute: number; candle: StoredCandle }[]>();
  for (const candle of [...fiveMinute].sort((a, b) => Date.parse(a.fromDate) - Date.parse(b.fromDate))) {
    const local = localTime(candle.fromDate, zone);
    if (local.date > today) continue;
    const { open, close } = hoursOn(local.date);
    if (local.minute < open || local.minute >= close) continue;
    if (!sessions.has(local.date)) sessions.set(local.date, []);
    sessions.get(local.date)!.push({ minute: local.minute, candle });
  }
  const todayBars = sessions.get(today) ?? [];
  const intraday = todayBars.map(bar => bar.candle);

  // A quote counts as the price only when it is no older than the newest bar's close, which stands
  // for the moment the bar ended or, while it was still forming, the moment its version was asked for; or
  // from today when only a daily bar is in progress. A quote stamped after now is no price.
  const quoteMs = quote && quote.price > 0 ? Date.parse(quote.at) : NaN;
  const quoteTime = Number.isFinite(quoteMs) && quoteMs <= now.getTime() ? localTime(quote!.at, zone) : null;
  const newestBar = intraday.length > 0 ? intraday[intraday.length - 1] : null;
  const closeAt = (bar: StoredCandle) => Math.min(Date.parse(bar.fromDate) + BAR_MS, Date.parse(bar.askedAt));
  const quoteCurrent = quoteTime !== null && (newestBar ? quoteMs >= closeAt(newestBar) : current ? quoteTime.date === today : true);
  const price = quoteCurrent ? quote!.price : newestBar ? newestBar.close : current ? current.close : null;
  const inSession = (at: string) => {
    if (!(Date.parse(at) <= now.getTime())) return false;
    const time = localTime(at, zone);
    return time.date === today && time.minute >= hours.open && time.minute < hours.close;
  };
  // Trades seen today in regular hours, whichever price was picked as current.
  const sessionTrades = [...observations, ...(quote ? [quote] : [])].filter(seen => seen.traded && seen.price > 0 && inSession(seen.at)).map(seen => seen.price);
  const average20 = lastMean(complete.map(candle => candle.close), 20);
  const average50 = lastMean(complete.map(candle => candle.close), 50);
  // Wilder's ATR, the lab's own formula, so a strategy trades on the ATR it was tested on.
  const atr14 = latestAtr(complete, 14);
  const priorClose = prior ? prior.close : null;
  const dayMove = price !== null && priorClose !== null ? price - priorClose : null;

  // Volume and the gap need every slot of a session: an earlier session counts only with every slot
  // of its hours that day, and today only with every slot that has ended, each asked for after it ended.
  // The oldest day in a 1,000-bar read usually starts part-way through, and a missing bar or one read
  // while still forming would understate the volume or hide a trade back through the prior close.
  const continuous = (bars: readonly { minute: number; candle: StoredCandle }[], open: number) => bars.every((bar, i) => bar.minute === open + 5 * i &&
    bar.candle.volume !== null && Date.parse(bar.candle.askedAt) >= Date.parse(bar.candle.fromDate) + BAR_MS);
  const slotsOf = ({ open, close }: { open: number; close: number }) => (close - open) / 5;
  const elapsed = Math.max(0, Math.min(slotsOf(hours), Math.floor((local.minute - hours.open) / 5)));
  const finished = todayBars.filter(bar => bar.minute < hours.open + 5 * elapsed);
  const sessionComplete = finished.length === elapsed && continuous(finished, hours.open);

  // Only the regular session's opening bar gives the open: the first bar read is not it, and the daily
  // bar's open can be an extended-hours trade.
  const sessionOpen = todayBars.length > 0 && todayBars[0].minute === hours.open ? intraday[0].open : null;
  const sessionToday = current !== null || intraday.length > 0;
  const sessionLows = intraday.length > 0 ? intraday.map(candle => candle.low) : current ? [current.low] : [];
  const sessionHighs = intraday.length > 0 ? intraday.map(candle => candle.high) : current ? [current.high] : [];
  const sessionLow = sessionToday ? Math.min(...sessionLows, ...sessionTrades) : null;
  const sessionHigh = sessionToday ? Math.max(...sessionHighs, ...sessionTrades) : null;
  const nowMinute = Math.min(local.minute, hours.close);
  const minutesSinceOpen = intraday.length > 0 ? Math.max(0, nowMinute - hours.open) : null;

  const earlier = [...sessions.entries()].filter(([date, bars]) => date < today && bars.length === slotsOf(hoursOn(date)) && continuous(bars, hoursOn(date).open))
    .slice(-VOLUME_DAYS).map(([, bars]) => bars);
  const volumeDays = earlier.length;
  const enough = volumeDays >= MIN_VOLUME_DAYS;
  const volumeToday = intraday.length > 0 && intraday.every(candle => candle.volume !== null) ? sum(intraday) : null;
  const averageVolume20 = enough ? mean(earlier.map(bars => sum(bars.map(bar => bar.candle)))) : null;
  const cutoff = elapsed > 0 && sessionComplete ? finished[finished.length - 1].minute : null;
  const usualSoFar = enough && cutoff !== null ? mean(earlier.map(bars => sum(bars.filter(bar => bar.minute <= cutoff).map(bar => bar.candle)))) : null;
  const volumeRatio = usualSoFar !== null && usualSoFar > 0 ? sum(finished.map(bar => bar.candle)) / usualSoFar : null;

  return {
    price,
    priorHigh: prior ? prior.high : null,
    priorLow: prior ? prior.low : null,
    priorClose,
    average20,
    average50,
    atr14,
    dayMovePct: dayMove !== null && priorClose ? (dayMove / priorClose) * 100 : null,
    dayMoveAtr: dayMove !== null && atr14 ? dayMove / atr14 : null,
    sessionToday,
    sessionOpen,
    sessionComplete,
    sessionLow,
    sessionHigh,
    gapAtr: sessionOpen !== null && priorClose !== null && atr14 ? (sessionOpen - priorClose) / atr14 : null,
    minutesSinceOpen,
    volumeToday,
    averageVolume20,
    volumeDays,
    volumeRatio,
    completedDays: complete.length,
  };
}
