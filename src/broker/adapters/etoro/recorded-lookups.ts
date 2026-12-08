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
      avgPrice: 219.89, avgConversionRate: 1, marketSpread: 0.12, markup: 0, fees: 0, taxes: 0 } }] };

export const recordedCloseLookup = { orderID: 398282540, statusID: 3, instrumentID: 1001, requestOccurred: '2026-12-04T02:21:02.853Z', proceeds: 54.80,
  positions: [{ positionID: 3653860078, occurred: '2026-12-04T02:21:02.947Z', rate: 219.18, units: 0.25, conversionRate: 1, amount: 54.97 }] };

// The same position's row in eToro's Demo closed-trade history, in the shape eToro answered it on 7 Dec 2026,
// its stop and target written as eToro's placeholders 0.0001 and 0.
export const recordedHistoryTrade = { netProfit: -0.19, closeRate: 219.18, closeTimestamp: '2026-12-04T02:21:02.947Z', positionId: 3653860078, instrumentId: 1001,
  isBuy: true, leverage: 1, openRate: 219.89, openTimestamp: '2026-12-04T02:05:06.983Z', stopLossRate: 0.0001, takeProfitRate: 0, trailingStopLoss: false,
  orderId: 398209780, socialTradeId: 0, parentPositionId: 0, investment: 54.97, initialInvestment: 54.97, fees: 0, units: 0.25 };

// The live Demo lookup of 7 Dec 2026 for a 2.3-unit BARC.L buy (order 398864599) limited at 196.70
// pence, in the shape eToro answered it while the position was open, account fields left out, its
// prices, rates and amounts made up. eToro quotes the stock in pence (asset.currency GBX) and the
// order in dollars (orderCurrency usd). After eToro closed the position at its target, the same
// lookup differed only in the execution's state.
export const RECORDED_LONDON_ORDER = { orderId: 398864599, instrumentId: 2013, symbol: 'BARC.L', units: 2.3, limitRate: 196.70, stopLossRate: 195.37, takeProfitRate: 197.21 };
export const RECORDED_LONDON_POSITION_ID = 3654565959;

export const recordedLondonOpenLookup = { portfolioId: 0, orderId: 398864599, action: 'open', transaction: 'buy', type: 'limitIOC', etoroOrderTypeId: 18,
  status: { id: 3, name: 'Filled', errorCode: 0 }, asset: { symbol: 'BARC.L', instrumentId: 2013, currency: 'GBX', settlementType: 'REAL', leverage: 1, side: 'long' },
  orderCurrency: 'usd', requestedAmount: 7.83, requestedUnits: 2.3, requestedContracts: 2.3, frozenAmount: 7.83, requestedLimitRate: 196.70,
  openStopLossRate: 195.37, openTakeProfitRate: 197.21, stopLossType: 'fixed', totalCosts: 0, positionsToClose: [],
  positionExecutions: [{ positionId: 3654565959, state: 'open', investedAmountCurrency: 1, initialExposureAccountCurrency: 7.810000,
    initialExposureAssetCurrency: 462.71, addedFunds: 0, marginAccountCurrency: 7.80, marginAssetCurrency: 462.4400000000000, remainingUnits: 2.3,
    remainingContracts: 2.3, stopLossRate: 195.37, takeProfitRate: 197.21,
    openingData: { openTime: '2026-12-07T14:38:47.887Z', orderId: 398864599, executionTime: '2026-12-07T14:38:48Z', units: 2.3, contracts: 2.3,
      avgPrice: 196.15, avgConversionRate: 0.0127, marketSpread: 0, markup: 0, priceId: 0, fees: 0, taxes: 0 } }],
  requestTime: '2026-12-07T14:38:47.887Z', lastUpdate: '2026-12-07T14:38:48.063Z', openActionType: 'customer', requestType: 'byUnits' };

export const recordedLondonClosedLookup = { ...recordedLondonOpenLookup,
  positionExecutions: [{ ...recordedLondonOpenLookup.positionExecutions[0], state: 'closed' }] };

// The same position's row in the Demo closed-trade history after eToro closed it at its target.
export const recordedLondonHistoryTrade = { netProfit: 0.05, closeRate: 197.22, closeTimestamp: '2026-12-07T14:46:04.673Z', positionId: 3654565959,
  instrumentId: 2013, isBuy: true, leverage: 1, openRate: 196.15, openTimestamp: '2026-12-07T14:38:48Z', stopLossRate: 195.37, takeProfitRate: 197.21,
  trailingStopLoss: false, orderId: 398864599, socialTradeId: 0, parentPositionId: 0, investment: 7.80, initialInvestment: 7.80, fees: 0, units: 2.3 };
