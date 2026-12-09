// Recorded five-minute AAPL bars for runs on recorded answers: count bars ending at nowMs, each
// closing at closePrice.
export function buildRecordedBars(nowMs: number, count: number, intervalMs: number, closePrice: number) {
  const bars = [];
  for (let i = 0; i < count; i++) {
    const fromMs = nowMs - (i + 1) * intervalMs;
    bars.push({
      instrumentId: 1001,
      fromDate: new Date(fromMs).toISOString(),
      open: closePrice - 1,
      high: closePrice + 1,
      low: closePrice - 2,
      close: closePrice,
      volume: 10_000,
    });
  }
  return bars;
}
