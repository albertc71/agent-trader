// Closed trades in the field spellings eToro's reference documents for the Demo closed-trade
// history. The reference gives no example answer and no live answer has been recorded, so each row
// is the recorded 0.25-unit AAPL buy of 4 Dec 2026 (see recorded-lookups.ts): its position, open
// rate and times as eToro answered them, closed at the rate and with the stop and target each row
// names. netProfit is units x (close - open), since eToro charged that buy no fees.
export function documentedHistoryTrade(close: { positionId: number; closeRate: number; closeTimestamp: string; stopLossRate: number; takeProfitRate: number }) {
  return { netProfit: Math.round(0.25 * (close.closeRate - 236.44) * 10_000) / 10_000, closeRate: close.closeRate, closeTimestamp: close.closeTimestamp,
    positionId: close.positionId, instrumentId: 1001, isBuy: true, leverage: 1, openRate: 236.44, openTimestamp: '2026-12-04T02:05:06.983Z',
    stopLossRate: close.stopLossRate, takeProfitRate: close.takeProfitRate, trailingStopLoss: false, orderId: 398209780, socialTradeId: 0,
    parentPositionId: 0, investment: 59.11, initialInvestment: 59.11, fees: 0, units: 0.25 };
}
