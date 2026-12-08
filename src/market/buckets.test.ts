// Intent: the approved market data part - code turns prior-day high and low, the 20- and 50-day
// averages, day move, volume against its 20-day average and ATR into named buckets for Jev, which is
// weak at numbers and dates, and tags news age in minutes. Prices are made up near the generated AAPL
// bars: prior-day high 239.40, low 231.60, close 234.50.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ageBucket, ageMinutes, bucketize } from './buckets.ts';
import type { Indicators } from './indicators.ts';

const aapl: Indicators = {
  price: 240, priorHigh: 239.4, priorLow: 231.6, priorClose: 234.5, average20: 237, average50: 228, atr14: 6,
  dayMovePct: 2.35, dayMoveAtr: (240 - 234.5) / 6, sessionToday: true, sessionOpen: 234.52, sessionLow: 231.55, sessionHigh: 240,
  gapAtr: (234.52 - 234.5) / 6, minutesSinceOpen: 95, sessionComplete: true, volumeToday: 30_000_000, averageVolume20: 50_000_000, volumeDays: 20, volumeRatio: 1.5, completedDays: 300,
};
const at = (overrides: Partial<Indicators>) => bucketize({ indicators: { ...aapl, ...overrides }, session: 'open', quoteAgeMs: 5_000 });

test('Spec buckets: a breakout day reads as words, with no numbers or dates', () => {
  const buckets = at({});
  assert.deepEqual(buckets, {
    session: 'market open', quote: 'quote fresh', priorHigh: 'above prior-day high', priorLow: 'above prior-day low',
    average20: 'near 20-day average', average50: 'above 50-day average', trend: '20-day average above 50-day average',
    dayMove: 'up on the day', gap: 'no gap', volume: 'volume above usual', volatility: 'normal volatility',
  });
  // The only digits a label may hold are the fixed window names, such as 20-day.
  for (const label of Object.values(buckets)) assert.doesNotMatch(label.replace(/\b(?:20|50)-day\b|\b30 minutes\b/g, ''), /\d/, label);
});

test('Spec buckets: prices against the prior-day high and low, a quarter ATR counting as just below or above', () => {
  // A quarter of a 6.00 ATR is 1.50, so 237.90 is the lowest price still just below 239.40.
  assert.equal(at({ price: 239.41 }).priorHigh, 'above prior-day high');
  assert.equal(at({ price: 239.4 }).priorHigh, 'just below prior-day high');
  assert.equal(at({ price: 237.9 }).priorHigh, 'just below prior-day high');
  assert.equal(at({ price: 237.85 }).priorHigh, 'below prior-day high');
  assert.equal(at({ price: 231.5 }).priorLow, 'below prior-day low');
  assert.equal(at({ price: 233.1 }).priorLow, 'just above prior-day low');
  assert.equal(at({ price: 233.2 }).priorLow, 'above prior-day low');
});

test('Spec buckets: distance from the 20- and 50-day averages in ATRs', () => {
  // ATR 6: near within 3.00, far beyond 12.00.
  assert.equal(at({ price: 240 }).average20, 'near 20-day average');
  assert.equal(at({ price: 240.1 }).average20, 'above 20-day average');
  assert.equal(at({ price: 249.1 }).average20, 'far above 20-day average');
  assert.equal(at({ price: 233.9 }).average20, 'below 20-day average');
  assert.equal(at({ price: 224.9 }).average20, 'far below 20-day average');
  assert.equal(at({ average20: 218, average50: 228 }).trend, '20-day average at or below 50-day average');
});

test('Spec buckets: day move in ATRs and volume against its usual level', () => {
  assert.equal(at({ dayMoveAtr: 0.2 }).dayMove, 'flat on the day');
  assert.equal(at({ dayMoveAtr: -0.5 }).dayMove, 'down on the day');
  assert.equal(at({ dayMoveAtr: 1.2 }).dayMove, 'up sharply on the day');
  assert.equal(at({ dayMoveAtr: -1.2 }).dayMove, 'down sharply on the day');
  const volume = [[0.4, 'volume well below usual'], [0.7, 'volume below usual'], [1, 'volume about usual'], [1.25, 'volume about usual'],
    [1.9, 'volume above usual'], [2.5, 'volume far above usual']] as const;
  for (const [ratio, label] of volume) assert.equal(at({ volumeRatio: ratio }).volume, label, String(ratio));
});

// Intent: the chosen warm-up rule - Jev gets a volume label only once the 20-session baseline exists.
test('Spec buckets: volume stays unknown until 20 earlier sessions are stored, though the ratio is shown', () => {
  assert.equal(at({ volumeDays: 19, volumeRatio: 1.5 }).volume, 'volume unknown');
  assert.equal(at({ volumeDays: 20, volumeRatio: 1.5 }).volume, 'volume above usual');
});

test('Spec buckets: a gap holds after 30 minutes only while the session stays beyond the prior close', () => {
  // A gap of 0.6 ATR: open 238.10 over a 234.50 close.
  const gapUp = { gapAtr: 0.6, sessionOpen: 238.1 };
  assert.equal(at({ ...gapUp, minutesSinceOpen: 20 }).gap, 'gap up, first 30 minutes');
  assert.equal(at({ ...gapUp, minutesSinceOpen: 30, sessionLow: 234.94 }).gap, 'gap up holding after 30 minutes');
  assert.equal(at({ ...gapUp, minutesSinceOpen: 30, sessionLow: 234.44 }).gap, 'gap up filled');
  assert.equal(at({ gapAtr: -0.6, minutesSinceOpen: 45, sessionHigh: 233.94 }).gap, 'gap down holding after 30 minutes');
  assert.equal(at({ gapAtr: -0.6, minutesSinceOpen: 45, sessionHigh: 234.94 }).gap, 'gap down filled');
  assert.equal(at({ sessionToday: false }).gap, 'no session today');
});

test('Spec buckets: too little history names an unknown bucket instead of a guess', () => {
  const thin = at({ average50: null, atr14: null, volumeRatio: null, dayMoveAtr: null, gapAtr: null });
  assert.equal(thin.average50, '50-day average unknown');
  assert.equal(thin.average20, '20-day average unknown');
  assert.equal(thin.trend, 'trend unknown');
  assert.equal(thin.volume, 'volume unknown');
  assert.equal(thin.dayMove, 'day move unknown');
  assert.equal(thin.volatility, 'volatility unknown');
  assert.equal(thin.priorHigh, 'above prior-day high');
});

test('Spec buckets: session and quote freshness', () => {
  assert.equal(bucketize({ indicators: aapl, session: 'closed', quoteAgeMs: null }).session, 'market closed');
  assert.equal(bucketize({ indicators: aapl, session: 'closed', quoteAgeMs: null }).quote, 'no quote');
  assert.equal(bucketize({ indicators: { ...aapl, minutesSinceOpen: 10 }, session: 'open', quoteAgeMs: 61_000 }).session, 'market open, first 30 minutes');
  assert.equal(bucketize({ indicators: aapl, session: 'open', quoteAgeMs: 61_000 }).quote, 'quote stale');
  assert.equal(bucketize({ indicators: aapl, session: 'unknown', quoteAgeMs: 0 }).session, 'market hours unknown');
});

test('Spec news age: tagged in whole minutes and as a bucket', () => {
  const now = new Date('2026-12-04T15:12:00Z');
  assert.equal(ageMinutes('2026-12-04T15:09:30Z', now), 2);
  assert.equal(ageMinutes('2026-12-04T15:13:00Z', now), 0);
  assert.equal(ageMinutes('2026-12-03T15:12:00Z', now), 1440);
  assert.equal(ageBucket(3), 'breaking, under 15 minutes old');
  assert.equal(ageBucket(59), 'under an hour old');
  assert.equal(ageBucket(239), 'a few hours old');
  assert.equal(ageBucket(1439), 'earlier today or overnight');
  assert.equal(ageBucket(1440), 'more than a day old');
});

test('Spec buckets: a gap is called holding only with every bar since the open, while a trade back through the prior close shows it filled', () => {
  const gapUp = { gapAtr: 0.6, sessionOpen: 238.1, minutesSinceOpen: 45 };
  assert.equal(at({ ...gapUp, sessionLow: 234.94, sessionComplete: false }).gap, 'gap up, fill unknown');
  assert.equal(at({ ...gapUp, sessionLow: 234.44, sessionComplete: false }).gap, 'gap up filled');
  assert.equal(at({ gapAtr: -0.6, minutesSinceOpen: 45, sessionHigh: 233.94, sessionComplete: false }).gap, 'gap down, fill unknown');
});
