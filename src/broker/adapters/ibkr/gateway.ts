// The narrow surface the paper broker needs from IB Gateway, as promises over the TWS API's calls and
// events (documented at interactivebrokers.github.io/tws-api). A stand-in implements it for offline
// checks; stoqey-gateway.ts implements it over @stoqey/ib. Nothing here connects to anything.

import type { RecordedExecution } from './execution-reconciliation.ts';

export type IbSide = 'BUY' | 'SELL';

export interface IbContract {
  conId: number;
  symbol: string;
  currency: string;
  exchange: string;
  secType?: string;
  primaryExch?: string;
  longName?: string;
  priceMagnifier?: number;
  orderTypes?: string;
  minSize?: number | null;
  sizeIncrement?: number | null;
  ineligibilityReasons?: readonly string[];
}

// One order as the API takes it. transmit false holds the order at Gateway until a later order in the
// same placement sets it true, which is how a bracket is sent as one unit.
export interface IbOrder {
  orderId: number;
  parentId?: number;
  action: IbSide;
  orderType: 'LMT' | 'STP' | 'MKT';
  totalQuantity: number;
  lmtPrice?: number;
  auxPrice?: number;
  tif: 'IOC' | 'GTC' | 'DAY';
  transmit: boolean;
  account: string;
  orderRef: string;
  whatIf?: boolean;
}

export type IbOrderStatusName = 'PendingSubmit' | 'PendingCancel' | 'PreSubmitted' | 'Submitted' | 'ApiCancelled' | 'Cancelled' | 'Filled' | 'Inactive';

// Identity fields come from the order's own report (openOrder, completedOrder); orderStatus alone carries none.
// What a sale of a lot was sized from: the lot's orders as the caller corroborated them (the protective ones
// have to still be ended, every one still carrying the fill count that was checked) and the validated
// executions behind the units, trusted ones that Gateway no longer lists included.
// What the caller corroborated about the lot it sized a sale to: each order's full identity and fill count, and the
// validated executions (full rows, trusted ones Gateway no longer lists included) behind the units.
export interface IbPlaceExpectation {
  // What the account must still report of the stock when the sale is dispatched: one holding of at least units.
  holding?: { account: string; conId: number; units: number };
  lot: {
    orders: readonly { clientId: number; orderId: number; permId: number; filled: number; conId: number; account: string; action: IbSide }[];
    executions: readonly RecordedExecution[];
    units: number;
  };
}
// What the account reported when the live engine checked a buy: its cash rows, its order rows, its executions and
// the shares of the stock bought and of each stock its book holds. A working buy, a fill, an execution or one of
// those holdings that differs or contradicts itself at the dispatch refuses the buy.
export interface IbBuyExpectation {
  buy: { account: string; cash: readonly IbAccountRow[]; orders: readonly IbOrderStatus[]; executions: readonly RecordedExecution[]; holdings: readonly { conId: number; pos: number }[] };
}
export interface IbEditExpectation {
  editOrders: readonly { clientId: number; orderId: number; permId: number; conId: number; account: string; action: IbSide; totalQuantity: number }[];
}
export interface IbCancelExpectation { permId: number; conId: number; account: string; action: IbSide }

export interface IbOrderStatus {
  orderId: number;
  // A completed order arrives with no order id or client id (the pinned decoder reads none): it is known by
  // its permanent id, which the journal binds from an open order's report.
  completed?: true;
  clientId?: number;
  conId?: number;
  account?: string;
  action?: IbSide;
  permId: number;
  status: IbOrderStatusName;
  filled: number;
  remaining: number;
  avgFillPrice: number;
  lmtPrice?: number;
  auxPrice?: number;
}

export interface IbExecution {
  execId: string;
  orderId: number;
  permId: number;
  clientId: number;
  conId: number;
  account: string;
  side: 'BOT' | 'SLD';
  shares: number;
  price: number;
  // ISO time Gateway reported for the execution.
  at: string;
  commission: number | null;
  commissionCurrency: string | null;
}

export interface IbWhatIf { commission: number | null; commissionCurrency: string | null }

export interface IbPriceIncrement { lowEdge: number; increment: number }

export interface IbQuote { conId: number; ask: number | null; bid: number | null; last?: number | null; marketDataType: number | null; tickType: number | null; sourceTimeMs: number | null }

export interface IbHistoricalBar {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

export interface IbHistoricalRequest {
  contract: IbContract;
  endDateTime?: string;
  durationStr: string;
  barSizeSetting: string;
  whatToShow?: string;
  useRTH?: number;
  formatDate?: number;
}

export interface IbAccountRow { tag: string; value: string; currency: string }

export interface IbGateway {
  nextOrderId(): Promise<number>;
  managedAccounts(): Promise<string>;
  accountSummary(tags: readonly string[]): Promise<IbAccountRow[]>;
  accountValues(): Promise<IbAccountRow[]>;
  positions(): Promise<{ account: string; conId: number; pos: number; avgCost: number }[]>;
  // Orders of every API client on the account, so an order this app lost track of still shows.
  openOrderStatuses(): Promise<IbOrderStatus[]>;
  // Orders that already reached a terminal state, of this API client.
  completedOrders(): Promise<IbOrderStatus[]>;
  executions(): Promise<IbExecution[]>;
  priceIncrements(conId: number): Promise<IbPriceIncrement[]>;
  contract(conId: number): Promise<IbContract | null>;
  contractBySymbol(symbol: string): Promise<IbContract | null>;
  searchContracts(symbol: string): Promise<IbContract[]>;
  quote(conId: number): Promise<IbQuote>;
  historicalData(request: IbHistoricalRequest): Promise<IbHistoricalBar[]>;
  // Sends the orders in one placement; the last must carry transmit true. A sale of a lot names, in expect, the
  // orders of that lot and the units the caller sized it to, so the gateway refuses it at the moment of
  // dispatch if the lot has changed since the caller read it.
  place(contract: IbContract, orders: readonly IbOrder[], expect?: IbPlaceExpectation | IbBuyExpectation | IbEditExpectation): Promise<void>;
  whatIf(contract: IbContract, order: IbOrder): Promise<IbWhatIf>;
  // Gateway cancels only an order the named API client placed, so the client travels with the number.
  // The expectation is the identity the caller corroborated; the gateway refuses the cancel at dispatch if the
  // order now carrying that number is a different one.
  cancel(orderId: number, clientId: number, expect?: IbCancelExpectation): Promise<void>;
  onDisconnect(listener: () => void): void;
  onManagedAccounts(listener: (accountsList: string) => void): void;
}
