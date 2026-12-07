// The live Demo lookups of 4 Dec 2026 for a 0.25-unit AAPL buy (order 398209780) limited at
// US$360 and its close (order 398282540), as eToro answered them, account fields left out, and
// the position's row in the closed-trade history read on 7 Dec 2026.
export const RECORDED_OPEN_ORDER = { orderId: 398209780, instrumentId: 1001, symbol: 'AAPL', limitRate: 360, units: 0.25 };
export const RECORDED_CLOSE_ORDER_ID = 398282540;
export const RECORDED_POSITION_ID = 3653860078;

export const recordedOpenLookup = { orderId: 398209780, action: 'open', transaction: 'buy', type: 'limitIOC', status: { id: 3, name: 'Filled', errorCode: 0 },
  asset: { symbol: 'AAPL', instrumentId: 1001, currency: 'USD', settlementType: 'REAL', leverage: 1, side: 'long' },
  orderCurrency: 'usd', requestedUnits: 0.25, requestedLimitRate: 360, totalCosts: 0,
  positionExecutions: [{ positionId: 3653860078, state: 'closed', remainingUnits: 0.25,
    openingData: { openTime: '2026-12-04T02:05:06.863Z', orderId: 398209780, executionTime: '2026-12-04T02:05:06.983Z', units: 0.25,
      avgPrice: 236.44, avgConversionRate: 1, marketSpread: 0.15, markup: 0, fees: 0, taxes: 0 } }] };

export const recordedCloseLookup = { orderID: 398282540, statusID: 3, instrumentID: 1001, requestOccurred: '2026-12-04T02:21:02.853Z', proceeds: 58.92,
  positions: [{ positionID: 3653860078, occurred: '2026-12-04T02:21:02.947Z', rate: 235.69, units: 0.25, conversionRate: 1, amount: 59.11 }] };

// The same position's row in eToro's Demo closed-trade history, as eToro answered it on 7 Dec 2026,
// its stop and target written as eToro's placeholders 0.0001 and 0.
export const recordedHistoryTrade = { netProfit: -0.21, closeRate: 235.69, closeTimestamp: '2026-12-04T02:21:02.947Z', positionId: 3653860078, instrumentId: 1001,
  isBuy: true, leverage: 1, openRate: 236.44, openTimestamp: '2026-12-04T02:05:06.983Z', stopLossRate: 0.0001, takeProfitRate: 0, trailingStopLoss: false,
  orderId: 398209780, socialTradeId: 0, parentPositionId: 0, investment: 59.11, initialInvestment: 59.11, fees: 0, units: 0.25 };
