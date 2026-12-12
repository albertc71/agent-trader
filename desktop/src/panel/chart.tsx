// A watched stock's stored five-minute bars as candles, with its fills and Jev chart screens as markers,
// drawn by TradingView Lightweight Charts.
import * as React from "react"
import { CandlestickSeries, ColorType, createChart, createSeriesMarkers, type SeriesMarker, type UTCTimestamp } from "lightweight-charts"

import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"

import { request, SYMBOLS, type ChartData } from "./model"
import { useView } from "./panel-state"
import { events, orderKinds } from "./words"

const BAR_SECONDS = 5 * 60

// A marker sits on the bar its moment falls in, since the chart places markers only on bar times.
const barTime = (iso: string) => (Math.floor(Date.parse(iso) / 1000 / BAR_SECONDS) * BAR_SECONDS) as UTCTimestamp

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

export function markersFor(data: ChartData): SeriesMarker<UTCTimestamp>[] {
  const fills = data.fills.map((fill): SeriesMarker<UTCTimestamp> => fill.kind === "open"
    ? { time: barTime(fill.executedAt), position: "belowBar", shape: "arrowUp", color: cssVar("--success"), text: `${orderKinds.open} ${fill.price}` }
    : { time: barTime(fill.executedAt), position: "aboveBar", shape: "arrowDown", color: cssVar("--destructive"), text: `${orderKinds.close} ${fill.price}` })
  const jev = data.jev.map((screen): SeriesMarker<UTCTimestamp> => ({
    time: barTime(screen.screenedAt), position: "aboveBar", shape: "circle", color: cssVar("--brand"), text: `${events["jev-chart"]} ${screen.entryMatch.toFixed(2)}`,
  }))
  return [...fills, ...jev].sort((a, b) => a.time - b.time)
}

export function PriceChart({ tick }: { tick: string | null }) {
  return useView() === "signals" ? <StockChart tick={tick} /> : null
}

// New bars, fills and chart checks arrive with each tick, so the chart is requested again when the tick changes.
function StockChart({ tick }: { tick: string | null }) {
  const [symbol, setSymbol] = React.useState(SYMBOLS[0])
  const [data, setData] = React.useState<ChartData | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const box = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    let current = true
    request("trader.chart", { symbol }).then(
      (answer) => { if (current) { setData(answer); setError(null) } },
      (failure: unknown) => { if (current) setError(failure instanceof Error ? failure.message : String(failure)) },
    )
    return () => { current = false }
  }, [symbol, tick])

  React.useEffect(() => {
    if (!box.current || !data?.bars.length) return
    const chart = createChart(box.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: cssVar("--card") },
        textColor: cssVar("--muted-foreground"),
        fontFamily: getComputedStyle(document.body).fontFamily,
        // TradingView's logo links to tradingview.com, as its licence asks; the window opens no link.
        attributionLogo: true,
      },
      grid: { vertLines: { color: cssVar("--border") }, horzLines: { color: cssVar("--border") } },
      timeScale: { timeVisible: true, secondsVisible: false },
      localization: { timeFormatter: (seconds: number) => new Date(seconds * 1000).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }) },
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: cssVar("--success"), downColor: cssVar("--destructive"), borderVisible: false,
      wickUpColor: cssVar("--success"), wickDownColor: cssVar("--destructive"),
    })
    series.setData(data.bars.map((bar) => ({ time: (Date.parse(bar.time) / 1000) as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close })))
    createSeriesMarkers(series, markersFor(data))
    // Two empty bars after the last one leave room for a marker's label on the newest bar, which the
    // price scale would otherwise cut off.
    chart.timeScale().setVisibleLogicalRange({ from: -0.5, to: data.bars.length + 1.5 })
    return () => chart.remove()
  }, [data])

  return (
    <div className="flex flex-col gap-2" data-testid="chart">
      <div className="flex items-center gap-2">
        <label htmlFor="chart-symbol" className="text-xs text-muted-foreground">Stock</label>
        <NativeSelect id="chart-symbol" size="sm" value={symbol} onChange={(event) => setSymbol(event.target.value)}>
          {SYMBOLS.map((name) => <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>)}
        </NativeSelect>
        {data ? (
          <span id="chart-counts" className="text-xs text-muted-foreground">
            {count(data.bars.length, "five-minute bar")} · {count(data.fills.length, "fill")} · <span title="Jev screens">{count(data.jev.length, "chart check")}</span>
          </span>
        ) : null}
      </div>
      {error ? <p className="text-xs text-destructive-foreground">{error}</p> : null}
      {data && !data.bars.length ? (
        <p className="empty rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">No five-minute bars stored for {data.symbol} yet.</p>
      ) : (
        <div ref={box} id="price-chart" title="Buy (open) · Sell (close) · Chart check (Jev)" className="h-[300px] w-full overflow-hidden rounded-lg border" />
      )}
      <p id="chart-notice" className="text-[11px] text-muted-foreground">
        TradingView Lightweight Charts™ Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
      </p>
    </div>
  )
}
