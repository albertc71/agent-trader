// The live Demo lookups of 4 Dec 2026 for a 0.25-unit AAPL buy (order 398209780) and its close
// (order 398282540), in the shape eToro answered them, account fields left out, and the position's
// row in the closed-trade history read on 7 Dec 2026. Prices and amounts are made up at the level
// of the generated bars in src/fixtures/generated-candles.json; eToro's recorded ones are not kept.
export const RECORDED_OPEN_ORDER = { orderId: 398209780, instrumentId: 1001, symbol: 'AAPL', limitRate: 245, units: 0.25 };
export const RECORDED_CLOSE_ORDER_ID = 398282540;
export const RECORDED_POSITION_ID = 3653860078;

export const recordedOpenLookup = { orderId: 398209780, action: 'open', transaction: 'buy', type: 'limitIOC', status: { id: 3, name: 'Filled', errorCode: 0 },
  asset: { symbol: 'AAPL', instrumentId: 1001, currency: 'USD', settlementType: 'REAL', leverage: 1, side: 'long' },
  orderCurrency: 'usd', requestedUnits: 0.25, requestedLimitRate: 245, totalCosts: 0,
  positionExecutions: [{ positionId: 3653860078, state: 'closed', remainingUnits: 0.25,
    openingData: { openTime: '2026-12-04T02:05:06.863Z', orderId: 398209780, executionTime: '2026-12-04T02:05:06.983Z', units: 0.25,
      avgPrice: 236.44, avgConversionRate: 1, marketSpread: 0.12, markup: 0, fees: 0, taxes: 0 } }] };

export const recordedCloseLookup = { orderID: 398282540, statusID: 3, instrumentID: 1001, requestOccurred: '2026-12-04T02:21:02.853Z', proceeds: 58.92,
  positions: [{ positionID: 3653860078, occurred: '2026-12-04T02:21:02.947Z', rate: 235.69, units: 0.25, conversionRate: 1, amount: 59.11 }] };

// The same position's row in eToro's Demo closed-trade history, in the shape eToro answered it on 7 Dec 2026,
// its stop and target written as eToro's placeholders 0.0001 and 0.
export const recordedHistoryTrade = { netProfit: -0.19, closeRate: 235.69, closeTimestamp: '2026-12-04T02:21:02.947Z', positionId: 3653860078, instrumentId: 1001,
  isBuy: true, leverage: 1, openRate: 236.44, openTimestamp: '2026-12-04T02:05:06.983Z', stopLossRate: 0.0001, takeProfitRate: 0, trailingStopLoss: false,
  orderId: 398209780, socialTradeId: 0, parentPositionId: 0, investment: 59.11, initialInvestment: 59.11, fees: 0, units: 0.25 };

// The live Demo lookup of 7 Dec 2026 for a 2.3-unit BARC.L buy (order 398864599) limited at 288.20
// pence, in the shape eToro answered it while the position was open, account fields left out, its
// prices, rates and amounts made up. eToro quotes the stock in pence (asset.currency GBX) and the
// order in dollars (orderCurrency usd). After eToro closed the position at its target, the same
// lookup differed only in the execution's state.
export const RECORDED_LONDON_ORDER = { orderId: 398864599, instrumentId: 2013, symbol: 'BARC.L', units: 2.3, limitRate: 288.2, stopLossRate: 286.25, takeProfitRate: 288.95 };
export const RECORDED_LONDON_POSITION_ID = 3654565959;

export const recordedLondonOpenLookup = { portfolioId: 0, orderId: 398864599, action: 'open', transaction: 'buy', type: 'limitIOC', etoroOrderTypeId: 18,
  status: { id: 3, name: 'Filled', errorCode: 0 }, asset: { symbol: 'BARC.L', instrumentId: 2013, currency: 'GBX', settlementType: 'REAL', leverage: 1, side: 'long' },
  orderCurrency: 'usd', requestedAmount: 8.42, requestedUnits: 2.3, requestedContracts: 2.3, frozenAmount: 8.42, requestedLimitRate: 288.2,
  openStopLossRate: 286.25, openTakeProfitRate: 288.95, stopLossType: 'fixed', totalCosts: 0, positionsToClose: [],
  positionExecutions: [{ positionId: 3654565959, state: 'open', investedAmountCurrency: 1, initialExposureAccountCurrency: 8.394954,
    initialExposureAssetCurrency: 661.02, addedFunds: 0, marginAccountCurrency: 8.39, marginAssetCurrency: 660.6299212598426, remainingUnits: 2.3,
    remainingContracts: 2.3, stopLossRate: 286.25, takeProfitRate: 288.95,
    openingData: { openTime: '2026-12-07T14:38:47.887Z', orderId: 398864599, executionTime: '2026-12-07T14:38:48Z', units: 2.3, contracts: 2.3,
      avgPrice: 287.4, avgConversionRate: 0.0127, marketSpread: 0, markup: 0, priceId: 0, fees: 0, taxes: 0 } }],
  requestTime: '2026-12-07T14:38:47.887Z', lastUpdate: '2026-12-07T14:38:48.063Z', openActionType: 'customer', requestType: 'byUnits' };

export const recordedLondonClosedLookup = { ...recordedLondonOpenLookup,
  positionExecutions: [{ ...recordedLondonOpenLookup.positionExecutions[0], state: 'closed' }] };

// The same position's row in the Demo closed-trade history after eToro closed it at its target.
export const recordedLondonHistoryTrade = { netProfit: 0.05, closeRate: 288.97, closeTimestamp: '2026-12-07T14:46:04.673Z', positionId: 3654565959,
  instrumentId: 2013, isBuy: true, leverage: 1, openRate: 287.4, openTimestamp: '2026-12-07T14:38:48Z', stopLossRate: 286.25, takeProfitRate: 288.95,
  trailingStopLoss: false, orderId: 398864599, socialTradeId: 0, parentPositionId: 0, investment: 8.39, initialInvestment: 8.39, fees: 0, units: 2.3 };
