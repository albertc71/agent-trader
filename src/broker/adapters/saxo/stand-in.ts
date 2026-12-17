// Local HTTP stand-in for Saxo OpenAPI (/sim/openapi/* and /openapi/*), bound to 127.0.0.1.
// Lets tests and offline runs exercise routes.ts, transport.ts, broker.ts, poller.ts, journal.ts,
// riskEngine and service.ts over real loopback HTTP without any Saxo account or network access.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SaxoInstrumentFormat } from './broker.ts';
import type { SaxoEnvironment, SaxoServiceGroup } from './venue.ts';

export interface StandInInstrument {
  uic: number;
  symbol: string;
  saxoSymbol: string;
  description: string;
  exchangeId: string;
  currency: string;
  isTradable?: boolean;
  format: SaxoInstrumentFormat;
  minOrderSize?: number;
  maxOrderSize?: number;
}

export interface StandInQuote {
  ask: number;
  bid: number;
  lastTraded: number;
  delayedByMinutes: number;
  priceTime?: string;
}

export interface StandInDisclaimer {
  DisclaimerToken: string;
  Title: string;
  Body: string;
  IsBlocking?: boolean;
  Conditions?: { Label: string; Type: 'Checkbox' | 'UserInput'; InputText?: string }[];
  ResponseOptions?: { Label: string; ResponseType: string }[];
}

export interface StandInRecordedRequest {
  environment: SaxoEnvironment;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  receivedAt: number;
}

export interface StandInOverrideReply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface SaxoStandInHistory {
  nextOrderId: number;
  nextPositionId: number;
  openOrders: Record<string, unknown>[];
  positions: Record<string, unknown>[];
  closedPositions: Record<string, unknown>[];
  auditActivities: Record<string, unknown>[];
}

export interface SaxoStandInOptions {
  history?: SaxoStandInHistory;
  accountKey?: string;
  clientKey?: string;
  accountSubType?: string;
  currency?: string;
  accountType?: string;
  useCashAsMarginCollateral?: boolean;
  isMarginTradingAllowed?: boolean;
  marginCollateralNotAvailable?: number;
  cashBalance?: number;
  instruments?: StandInInstrument[];
  quotes?: Record<number, StandInQuote>;
  fxQuotes?: Record<string, StandInQuote & { uic?: number }>;
  candles?: Record<number, Record<number, { Time: string; Open: number; High: number; Low: number; Close: number; Volume?: number }[]>>;
  disclaimers?: Record<number, StandInDisclaimer[]>;
  precheckDisclaimers?: Record<number, string[]>;
  placeDisclaimers?: Record<number, string[]>;
  autoFillIocBuys?: boolean;
  onRequest?: (req: StandInRecordedRequest) => StandInOverrideReply | 'hang' | 'drop' | null | void;
  now?: () => number;
}

const DEFAULT_INSTRUMENTS: StandInInstrument[] = [
  {
    uic: 211,
    symbol: 'AAPL',
    saxoSymbol: 'AAPL:xnas',
    description: 'Apple Inc.',
    exchangeId: 'XNAS',
    currency: 'USD',
    format: { Decimals: 2, TickSize: 0.01 },
  },
  {
    uic: 2568,
    symbol: 'VOD.L',
    saxoSymbol: 'VOD:xlon',
    description: 'Vodafone Group PLC',
    exchangeId: 'LSE_SETS',
    currency: 'GBX',
    format: {
      Decimals: 2,
      TickSizeScheme: {
        DefaultTickSize: 0.5,
        Elements: [
          { HighPrice: 100, TickSize: 0.05 },
          { HighPrice: 500, TickSize: 0.1 },
        ],
      },
    },
  },
];

const groupForPath = (path: string): SaxoServiceGroup => {
  if (path.startsWith('/port/')) return 'port';
  if (path.startsWith('/ref/')) return 'ref';
  if (path.startsWith('/chart/')) return 'chart';
  if (path.startsWith('/dm/')) return 'dm';
  if (path.startsWith('/cs/')) return 'cs';
  return 'trade';
};

export function createSaxoStandIn(options: SaxoStandInOptions = {}) {
  const now = options.now ?? Date.now;
  const accountKey = options.accountKey ?? 'saxo-sim-acct-1';
  const clientKey = options.clientKey ?? 'saxo-sim-client-1';
  const accountSubType = options.accountSubType ?? 'Normal';
  const currency = options.currency ?? 'USD';
  const fxQuotes = new Map<string, StandInQuote & { uic: number }>();
  const defaultFx = options.fxQuotes ?? { GBPUSD: { uic: 31, ask: 1.2702, bid: 1.2698, lastTraded: 1.27, delayedByMinutes: 0 } };
  for (const [pair, q] of Object.entries(defaultFx)) {
    fxQuotes.set(pair.toUpperCase(), { ...q, uic: q.uic ?? 31 });
  }

  const history = options.history ? structuredClone(options.history) : undefined;
  const acceptedDisclaimers = new Set<string>();
  const state = {
    cashBalance: options.cashBalance ?? 100_000,
    nextOrderId: history?.nextOrderId ?? 50_001,
    nextPositionId: history?.nextPositionId ?? 80_001,
    instruments: [...(options.instruments ?? DEFAULT_INSTRUMENTS)],
    quotes: new Map<number, StandInQuote>(Object.entries(options.quotes ?? {}).map(([k, v]) => [Number(k), { ...v }])),
    fxQuotes,
    candles: new Map<number, Record<number, { Time: string; Open: number; High: number; Low: number; Close: number; Volume?: number }[]>>(
      Object.entries(options.candles ?? {}).map(([k, v]) => [Number(k), v]),
    ),
    disclaimers: new Map<number, StandInDisclaimer[]>(Object.entries(options.disclaimers ?? {}).map(([k, v]) => [Number(k), [...v]])),
    precheckDisclaimers: new Map<number, string[]>(Object.entries(options.precheckDisclaimers ?? {}).map(([k, v]) => [Number(k), [...v]])),
    placeDisclaimers: new Map<number, string[]>(Object.entries(options.placeDisclaimers ?? {}).map(([k, v]) => [Number(k), [...v]])),
    openOrders: (history?.openOrders ?? []) as Record<string, any>[],
    positions: (history?.positions ?? []) as Record<string, any>[],
    closedPositions: (history?.closedPositions ?? []) as Record<string, any>[],
    auditActivities: (history?.auditActivities ?? []) as Record<string, any>[],
    requests: [] as StandInRecordedRequest[],
  };

  for (const inst of state.instruments) {
    if (!state.quotes.has(inst.uic)) {
      state.quotes.set(inst.uic, { ask: 40, bid: 39.95, lastTraded: 40, delayedByMinutes: 0 });
    }
  }

  function sendJson(res: http.ServerResponse, status: number, body: unknown, orderWrite = false, extraHeaders?: Record<string, string>) {
    res.writeHead(status, {
      'content-type': 'application/json',
      'x-ratelimit-session-limit': '120',
      'x-ratelimit-session-remaining': '119',
      'x-ratelimit-session-reset': '60',
      'x-ratelimit-appday-limit': '10000000',
      'x-ratelimit-appday-remaining': '9999999',
      'x-ratelimit-appday-reset': '86400',
      ...(orderWrite ? {
        'x-ratelimit-sessionorders-limit': '1',
        'x-ratelimit-sessionorders-remaining': '0',
        'x-ratelimit-sessionorders-reset': '1',
      } : {}),
      ...(extraHeaders ?? {}),
    });
    res.end(JSON.stringify(body));
  }

  function handlePlaceOrder(body: Record<string, any>): { status: number; body: unknown } {
    const uic = Number(body.Uic);
    const placeTokens = state.placeDisclaimers.get(uic) ?? [];
    if (placeTokens.length > 0) {
      return {
        status: 400,
        body: {
          ErrorInfo: { ErrorCode: 'PreTradeDisclaimers' },
          PreTradeDisclaimers: { DisclaimerContext: `ctx-place-${uic}`, DisclaimerTokens: placeTokens },
        },
      };
    }

    const amount = Number(body.Amount);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      return { status: 400, body: { ErrorInfo: { ErrorCode: 'InvalidOrderAmount' } } };
    }
    if (body.ManualOrder !== false) {
      return { status: 400, body: { ErrorInfo: { ErrorCode: 'InvalidManualOrder' } } };
    }

    const buySell = String(body.BuySell ?? '');
    const extRef = typeof body.ExternalReference === 'string' ? body.ExternalReference : '';
    const orderId = state.nextOrderId++;
    const ts = new Date(now()).toISOString();

    if (buySell === 'Buy') {
      const price = Number(body.OrderPrice);
      const nested = Array.isArray(body.Orders) ? body.Orders as Record<string, any>[] : [];
      const childIds = nested.map(() => state.nextOrderId++);
      const childResponses = childIds.map(id => ({ OrderId: String(id) }));

      if (options.autoFillIocBuys !== false) {
        const positionId = state.nextPositionId++;
        const inst = state.instruments.find(i => i.uic === uic);
        const instCur = inst?.currency === 'GBX' ? 'GBP' : (inst?.currency ?? 'USD');
        const tradeGbp = inst?.currency === 'GBX' ? amount * price * 0.01 : amount * price;
        const gbpUsd = state.fxQuotes.get('GBPUSD')?.lastTraded ?? 1.27;
        const deduct = currency === 'GBP'
          ? (instCur === 'GBP' ? tradeGbp : (amount * price) / gbpUsd)
          : (instCur === 'GBP' ? tradeGbp * gbpUsd : amount * price);
        state.cashBalance = Number((state.cashBalance - deduct).toFixed(4));
        const stopOrder = nested.find(o => o.OrderType === 'Stop');
        const limitOrder = nested.find(o => o.OrderType === 'Limit');
        const relatedOpenOrders = nested.map((child, idx) => ({
          OrderId: childIds[idx],
          AccountKey: accountKey,
          AssetType: 'Stock',
          OpenOrderType: child.OrderType,
          Price: child.OrderPrice,
          Amount: child.Amount,
          Uic: uic,
          BuySell: child.BuySell,
          ManualOrder: child.ManualOrder,
          Duration: child.OrderDuration,
          ExternalReference: child.ExternalReference,
          RelatedPositionId: positionId,
          Status: 'Working',
        }));
        for (const rel of relatedOpenOrders) state.openOrders.push(rel);
        state.positions.push({
          PositionId: positionId,
          PositionBase: {
            AccountKey: accountKey,
            Uic: uic,
            AssetType: 'Stock',
            Amount: amount,
            OpenPrice: price,
            SourceOrderId: orderId,
            RelatedOpenOrders: relatedOpenOrders,
          },
          PositionView: {
            ...(stopOrder ? { StopLossPrice: stopOrder.OrderPrice } : {}),
            ...(limitOrder ? { TakeProfitPrice: limitOrder.OrderPrice } : {}),
          },
        });
        state.auditActivities.push({
          OrderId: orderId,
          ExternalReference: extRef,
          Uic: uic,
          BuySell: 'Buy',
          Status: 'FinalFill',
          FilledAmount: amount,
          ExecutionPrice: price,
          ActivityTime: ts,
          PositionId: positionId,
          Commission: 0.08,
        });
      } else {
        state.openOrders.push({
          OrderId: orderId,
          AccountKey: accountKey,
          AssetType: 'Stock',
          Uic: uic,
          BuySell: 'Buy',
          OpenOrderType: body.OrderType,
          Amount: amount,
          Price: price,
          Duration: body.OrderDuration,
          Status: 'Working',
          ExternalReference: extRef,
        });
      }
      return { status: 201, body: { OrderId: String(orderId), Orders: childResponses } };
    }

    if (buySell === 'Sell') {
      const posId = Number(body.PositionId);
      const posIdx = state.positions.findIndex(p => p.PositionId === posId);
      if (posIdx < 0) return { status: 400, body: { ErrorInfo: { ErrorCode: 'PositionNotFound' } } };
      const pos = state.positions[posIdx];
      const base = pos.PositionBase;
      const quote = state.quotes.get(uic);
      const fillPrice = quote?.bid ?? base.OpenPrice ?? 40;
      const remaining = base.Amount - amount;
      const inst = state.instruments.find(i => i.uic === uic);
      const instCur = inst?.currency === 'GBX' ? 'GBP' : (inst?.currency ?? 'USD');
      const gbpUsd = state.fxQuotes.get('GBPUSD')?.lastTraded ?? 1.27;
      const credit = currency === 'GBP'
        ? (instCur === 'GBP' ? amount * fillPrice * 0.01 : (amount * fillPrice) / gbpUsd)
        : (instCur === 'GBP' ? amount * fillPrice * 0.01 * gbpUsd : amount * fillPrice);
      state.cashBalance = Number((state.cashBalance + credit).toFixed(4));
      if (remaining <= 0) {
        state.positions.splice(posIdx, 1);
        const rawPnl = (fillPrice - base.OpenPrice) * amount;
        const basePnl = currency === 'GBP'
          ? (instCur === 'GBP' ? rawPnl * 0.01 : rawPnl / gbpUsd)
          : (instCur === 'GBP' ? rawPnl * 0.01 * gbpUsd : rawPnl);
        state.closedPositions.push({
          ClosedPosition: {
            ClosedPositionId: posId,
            OpeningPositionId: posId,
            Uic: uic,
            Amount: amount,
            ClosingPrice: fillPrice,
            ExecutionTimeClose: ts,
            ClosedProfitLossInBaseCurrency: Number(basePnl.toFixed(2)),
            CostClosingInBaseCurrency: 0.05,
            SourceOrderId: base.SourceOrderId,
          },
        });
      } else {
        base.Amount = remaining;
      }
      state.auditActivities.push({
        OrderId: orderId,
        ExternalReference: extRef,
        Uic: uic,
        BuySell: 'Sell',
        Status: 'FinalFill',
        FilledAmount: amount,
        ExecutionPrice: fillPrice,
        ActivityTime: ts,
        PositionId: posId,
        Commission: 0.05,
      });
      return { status: 201, body: { OrderId: String(orderId) } };
    }

    return { status: 400, body: { ErrorInfo: { ErrorCode: 'UnsupportedSide' } } };
  }

  const server = http.createServer((req, res) => {
    const rawUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    let environment: SaxoEnvironment | null = null;
    let path = '';
    if (rawUrl.pathname.startsWith('/sim/openapi/')) {
      environment = 'sim';
      path = rawUrl.pathname.slice('/sim/openapi'.length);
    } else if (rawUrl.pathname.startsWith('/openapi/')) {
      environment = 'live';
      path = rawUrl.pathname.slice('/openapi'.length);
    }
    if (!environment) {
      res.writeHead(404).end();
      return;
    }
    const query = Object.fromEntries(rawUrl.searchParams.entries());
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (text.length > 0) {
        try { body = JSON.parse(text); } catch { body = text; }
      }
      const recorded: StandInRecordedRequest = {
        environment,
        method: req.method ?? 'GET',
        path,
        query,
        headers: req.headers,
        body,
        receivedAt: now(),
      };
      state.requests.push(recorded);
      const group = groupForPath(path);
      const isOrderWrite = group === 'trade' && (recorded.method === 'POST' || recorded.method === 'PATCH' || recorded.method === 'DELETE') && path !== '/trade/v2/orders/precheck';

      const override = options.onRequest?.(recorded);
      if (override === 'hang') return;
      if (override === 'drop') { req.destroy(); return; }
      if (override) {
        sendJson(res, override.status, override.body ?? {}, isOrderWrite, override.headers);
        return;
      }

      if (recorded.method === 'GET' && path === '/port/v1/clients/me') {
        sendJson(res, 200, { ClientKey: clientKey, Name: 'StandIn Client' });
        return;
      }
      if (recorded.method === 'GET' && path === '/port/v1/accounts/me') {
        sendJson(res, 200, {
          Data: [{
            AccountKey: accountKey,
            ClientKey: clientKey,
            AccountSubType: accountSubType,
            Currency: currency,
            ...(options.accountType !== undefined ? { AccountType: options.accountType } : {}),
            ...(options.useCashAsMarginCollateral !== undefined ? { UseCashPositionsAsMarginCollateral: options.useCashAsMarginCollateral } : {}),
            ...(options.isMarginTradingAllowed !== undefined ? { IsMarginTradingAllowed: options.isMarginTradingAllowed } : {}),
            IsDefault: true,
            Active: true,
          }],
        });
        return;
      }
      if (recorded.method === 'GET' && (path === '/port/v1/balances/me' || path === '/port/v1/balances')) {
        const gbpUsd = state.fxQuotes.get('GBPUSD')?.lastTraded ?? 1.27;
        const holds = state.openOrders
          .filter(o => o.BuySell === 'Buy' && o.Status === 'Working')
          .reduce((sum, o) => {
            const inst = state.instruments.find(i => i.uic === o.Uic);
            const raw = o.Amount * (o.Price ?? o.OrderPrice ?? 0);
            if (currency === 'GBP') return sum + (inst?.currency === 'GBX' ? raw * 0.01 : raw / gbpUsd);
            return sum + (inst?.currency === 'GBX' ? raw * 0.01 * gbpUsd : raw);
          }, 0);
        const cashAvailable = Math.max(0, Number((state.cashBalance - holds).toFixed(4)));
        sendJson(res, 200, {
          CashBalance: state.cashBalance,
          CashAvailableForTrading: cashAvailable,
          CollateralAvailable: cashAvailable,
          InitialMargin: {},
          Currency: currency,
          MarginCollateralNotAvailable: options.marginCollateralNotAvailable ?? 0,
        });
        return;
      }
      if (recorded.method === 'GET' && (path === '/port/v1/positions/me' || path === '/port/v1/positions')) {
        sendJson(res, 200, { Data: state.positions });
        return;
      }
      if (recorded.method === 'GET' && (path === '/port/v1/orders/me' || path === '/port/v1/orders')) {
        const filterId = query.OrderId ? Number(query.OrderId) : null;
        const rows = filterId !== null ? state.openOrders.filter(o => o.OrderId === filterId) : state.openOrders;
        sendJson(res, 200, { Data: rows });
        return;
      }
      if (recorded.method === 'GET' && (path === '/port/v1/closedpositions/me' || path === '/port/v1/closedpositions')) {
        sendJson(res, 200, { Data: state.closedPositions });
        return;
      }
      if (recorded.method === 'GET' && path === '/cs/v1/audit/orderactivities') {
        const orderId = query.OrderId ? Number(query.OrderId) : null;
        const extRef = query.ExternalReference;
        const rows = state.auditActivities.filter(a =>
          (orderId === null || a.OrderId === orderId) &&
          (extRef === undefined || a.ExternalReference === extRef),
        );
        sendJson(res, 200, { Data: rows });
        return;
      }
      if (recorded.method === 'GET' && path === '/ref/v1/instruments') {
        if (query.AssetTypes === 'FxSpot') {
          const kw = (query.Keywords ?? '').toUpperCase();
          const fx = state.fxQuotes.get(kw);
          sendJson(res, 200, {
            Data: fx ? [{
              Identifier: fx.uic,
              Symbol: kw,
              Description: `${kw} Spot`,
              AssetType: 'FxSpot',
              IsTradable: true,
              CurrentRate: fx.lastTraded,
            }] : [],
          });
          return;
        }
        const kw = (query.Keywords ?? '').toUpperCase();
        const exch = query.ExchangeId?.toUpperCase();
        const matches = state.instruments.filter(i =>
          (!kw || i.symbol.toUpperCase().includes(kw) || i.saxoSymbol.toUpperCase().includes(kw)) &&
          (!exch || i.exchangeId.toUpperCase() === exch),
        );
        sendJson(res, 200, {
          Data: matches.map(i => ({
            Identifier: i.uic,
            Symbol: i.saxoSymbol,
            Description: i.description,
            ExchangeId: i.exchangeId,
            IsTradable: i.isTradable ?? true,
            CurrentRate: state.quotes.get(i.uic)?.lastTraded ?? null,
          })),
        });
        return;
      }
      if (recorded.method === 'GET' && path.startsWith('/ref/v1/instruments/details/')) {
        const uic = Number(path.split('/')[5]);
        const inst = state.instruments.find(i => i.uic === uic);
        if (!inst) { sendJson(res, 404, { ErrorInfo: { ErrorCode: 'InstrumentNotFound' } }); return; }
        sendJson(res, 200, {
          Uic: inst.uic,
          Symbol: inst.saxoSymbol,
          Description: inst.description,
          ExchangeId: inst.exchangeId,
          CurrencyCode: inst.currency,
          AssetType: 'Stock',
          TradableAs: ['Stock'],
          IsTradable: inst.isTradable ?? true,
          Format: inst.format,
          OrderSetting: { MinOrderSize: inst.minOrderSize ?? 1, MaxOrderSize: inst.maxOrderSize ?? 10_000, TickSize: inst.format.TickSize },
        });
        return;
      }
      if (recorded.method === 'GET' && path === '/ref/v1/instruments/details') {
        const uics = (query.Uics ?? '').split(',').map(Number);
        const rows = state.instruments.filter(i => uics.includes(i.uic)).map(inst => ({
          Uic: inst.uic,
          Symbol: inst.saxoSymbol,
          Description: inst.description,
          ExchangeId: inst.exchangeId,
          CurrencyCode: inst.currency,
          AssetType: 'Stock',
          TradableAs: ['Stock'],
          IsTradable: inst.isTradable ?? true,
          Format: inst.format,
          OrderSetting: { MinOrderSize: inst.minOrderSize ?? 1, MaxOrderSize: inst.maxOrderSize ?? 10_000, TickSize: inst.format.TickSize },
        }));
        sendJson(res, 200, { Data: rows });
        return;
      }
      if (recorded.method === 'GET' && path === '/trade/v1/infoprices/list') {
        const uics = (query.Uics ?? '').split(',').map(Number);
        const ts = new Date(now()).toISOString();
        if (query.AssetType === 'FxSpot') {
          const rows = [...state.fxQuotes.values()].filter(fx => uics.includes(fx.uic)).map(q => ({
            Uic: q.uic,
            AssetType: 'FxSpot',
            LastUpdated: q.priceTime ?? ts,
            Quote: { Ask: q.ask, Bid: q.bid, Mid: (q.ask + q.bid) / 2, DelayedByMinutes: q.delayedByMinutes },
            PriceInfoDetails: { LastTraded: q.lastTraded },
          }));
          sendJson(res, 200, { Data: rows });
          return;
        }
        const rows = uics.flatMap(uic => {
          const q = state.quotes.get(uic);
          if (!q) return [];
          return [{
            Uic: uic,
            AssetType: 'Stock',
            LastUpdated: q.priceTime ?? ts,
            Quote: { Ask: q.ask, Bid: q.bid, Mid: (q.ask + q.bid) / 2, DelayedByMinutes: q.delayedByMinutes },
            PriceInfoDetails: { LastTraded: q.lastTraded },
          }];
        });
        sendJson(res, 200, { Data: rows });
        return;
      }
      if (recorded.method === 'GET' && path === '/chart/v3/charts') {
        const uic = Number(query.Uic);
        const horizon = Number(query.Horizon);
        const count = Number(query.Count);
        const series = state.candles.get(uic)?.[horizon] ?? [];
        sendJson(res, 200, { Data: series.slice(-count) });
        return;
      }
      if (recorded.method === 'GET' && path === '/dm/v2/disclaimers') {
        const uic = query.Uic ? Number(query.Uic) : null;
        const tokens = query.DisclaimerTokens ? query.DisclaimerTokens.split(',') : null;
        let rows: StandInDisclaimer[] = [];
        if (uic !== null && state.disclaimers.has(uic)) rows = state.disclaimers.get(uic)!;
        else rows = [...state.disclaimers.values()].flat();
        if (tokens) rows = rows.filter(d => tokens.includes(d.DisclaimerToken));
        sendJson(res, 200, { Data: rows });
        return;
      }
      if (recorded.method === 'POST' && path === '/dm/v2/disclaimers') {
        const reply = body && typeof body === 'object' ? body as Record<string, unknown> : {};
        const { DisclaimerContext, DisclaimerToken, ResponseType, UserInput } = reply;
        const context = typeof DisclaimerContext === 'string' ? /^ctx-(pre|place)-(\d+)$/.exec(DisclaimerContext) : null;
        const expectedTokens = context && (context[1] === 'pre' ? state.precheckDisclaimers : state.placeDisclaimers).get(Number(context[2]));
        const notice = context && state.disclaimers.get(Number(context[2]))?.find(row => row.DisclaimerToken === DisclaimerToken);
        const expected = notice && notice.Conditions?.find(condition => condition.Type === 'UserInput')?.InputText;
        const key = `${DisclaimerContext}:${DisclaimerToken}`;
        if (!notice || notice.IsBlocking !== false || typeof DisclaimerToken !== 'string' || !expectedTokens?.includes(DisclaimerToken) ||
            ResponseType !== 'Accepted' || !notice.ResponseOptions?.some(option => option.ResponseType === ResponseType) ||
            UserInput !== expected || acceptedDisclaimers.has(key)) {
          sendJson(res, 400, { ErrorInfo: { ErrorCode: 'InvalidRequest' } });
          return;
        }
        acceptedDisclaimers.add(key);
        res.writeHead(204).end();
        return;
      }
      if (recorded.method === 'POST' && path === '/trade/v2/orders/precheck') {
        const reqBody = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
        const uic = Number(reqBody.Uic);
        const amount = Number(reqBody.Amount ?? 1);
        const price = Number(reqBody.OrderPrice ?? 1);
        const discTokens = state.precheckDisclaimers.get(uic) ?? [];
        if (discTokens.length > 0) {
          sendJson(res, 200, { PreTradeDisclaimers: { DisclaimerContext: `ctx-pre-${uic}`, DisclaimerTokens: discTokens } });
          return;
        }
        const inst = state.instruments.find(i => i.uic === uic);
        const instCur = inst?.currency === 'GBX' ? 'GBP' : (inst?.currency ?? 'USD');
        const gbpUsd = state.fxQuotes.get('GBPUSD')?.lastTraded ?? 1.27;
        const notionalInst = amount * price * (inst?.currency === 'GBX' ? 0.01 : 1);
        const cur = currency === 'GBP' ? 'GBP' : instCur;
        const notional = cur === 'GBP' && instCur === 'USD' ? notionalInst / gbpUsd : notionalInst;
        const comm = Math.max(0.01, Number((notional * 0.0008).toFixed(2)));
        const fxFee = currency === 'GBP' && instCur === 'USD' ? Number((notional * 0.006).toFixed(2)) : 0;
        const duty = inst?.currency === 'GBX' ? Number((notional * 0.005).toFixed(2)) : 0;
        sendJson(res, 200, {
          EstimatedCashRequired: Number((notional + comm + fxFee + duty).toFixed(2)),
          EstimatedCashRequiredCurrency: cur,
          Commissions: {
            Commission: comm,
            ...(fxFee > 0 ? { CurrencyConversionFee: fxFee } : {}),
            StampDuty: duty,
            Currency: cur,
          },
        });
        return;
      }
      if (recorded.method === 'POST' && path === '/trade/v2/orders') {
        const result = handlePlaceOrder((body && typeof body === 'object' ? body : {}) as Record<string, any>);
        sendJson(res, result.status, result.body, true);
        return;
      }
      if (recorded.method === 'PATCH' && path === '/trade/v2/orders') {
        const reqBody = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
        if (reqBody.ManualOrder !== false) {
          sendJson(res, 400, { ErrorInfo: { ErrorCode: 'InvalidManualOrder' } }, true);
          return;
        }
        if (typeof reqBody.AccountKey !== 'string' || !Number.isSafeInteger(Number(reqBody.OrderId)) || reqBody.AssetType !== 'Stock' ||
            !Number.isSafeInteger(Number(reqBody.Uic)) || !Number.isSafeInteger(Number(reqBody.Amount)) ||
            !['Buy', 'Sell'].includes(String(reqBody.BuySell)) || typeof reqBody.OrderType !== 'string' ||
            typeof reqBody.OrderPrice !== 'number' || typeof reqBody.OrderDuration?.DurationType !== 'string') {
          sendJson(res, 400, { ErrorInfo: { ErrorCode: 'InvalidOrderPatchFields' } }, true);
          return;
        }
        const order = state.openOrders.find(o => o.OrderId === Number(reqBody.OrderId));
        if (!order) { sendJson(res, 404, { ErrorInfo: { ErrorCode: 'OrderNotFound' } }, true); return; }
        order.Price = reqBody.OrderPrice;
        sendJson(res, 200, { OrderId: String(order.OrderId) }, true);
        return;
      }
      if (recorded.method === 'DELETE' && path.startsWith('/trade/v2/orders/')) {
        const ids = path.slice('/trade/v2/orders/'.length).split(',').map(Number);
        const ts = new Date(now()).toISOString();
        for (const id of ids) {
          const idx = state.openOrders.findIndex(o => o.OrderId === id);
          if (idx >= 0) {
            const [removed] = state.openOrders.splice(idx, 1);
            state.auditActivities.push({
              OrderId: id,
              ExternalReference: removed.ExternalReference ?? '',
              Uic: removed.Uic,
              BuySell: removed.BuySell,
              Status: 'Cancelled',
              FilledAmount: 0,
              ActivityTime: ts,
              PositionId: removed.RelatedPositionId,
            });
          }
        }
        sendJson(res, 200, { Orders: ids.map(id => ({ OrderId: String(id) })) }, true);
        return;
      }

      sendJson(res, 404, { ErrorInfo: { ErrorCode: 'NotFound' } });
    });
  });

  let origin: string | null = null;
  async function start(port = 0): Promise<string> {
    if (origin) return origin;
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${addr.port}`;
    return origin;
  }
  async function close(): Promise<void> {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    origin = null;
  }

  return {
    start,
    close,
    get origin() { return origin; },
    state,
  };
}
