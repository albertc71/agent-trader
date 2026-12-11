// Child process for stoqey-gateway.test.ts: builds the pinned SDK object the way the engine does, from an
// empty working folder, and prints what it observed. It never calls connect.
import net from 'node:net';
import { createPaperGatewayClient, LISTENED_EVENTS, USED_METHODS } from './stoqey-gateway.ts';
import { readPaperSummary } from './sdk-reader.ts';

let connects = 0;
for (const name of ['connect', 'createConnection'] as const) {
  (net as unknown as Record<string, unknown>)[name] = () => { connects += 1; throw new Error('transport write prohibited in this fixture'); };
}
net.Socket.prototype.connect = function () { connects += 1; throw new Error('transport write prohibited in this fixture'); } as typeof net.Socket.prototype.connect;

const sdk = await import('@stoqey/ib');
// The factory keeps the SDK object to itself; a subclass lets this fixture feed it callbacks.
let captured: unknown;
class Captured extends sdk.IBApi { constructor(options: never) { super(options); captured = this; } }
const { gateway } = createPaperGatewayClient(Captured as never, { host: '127.0.0.1', port: 4002, clientId: 7, account: 'DU1234567', timeoutMs: 100 });
const api = captured as object;
const eventNames = Object.values(sdk.EventName) as string[];
const records = api as unknown as Record<string, unknown> & { emit(event: string, ...args: unknown[]): boolean };
const answers: Record<string, unknown> = {};
// Messages the pinned decoder itself turns into events: the fields below are what Gateway's wire protocol
// carries, so the adapter sees the real argument order, not one this fixture invented.
const { Decoder } = await import('@stoqey/ib/dist/core/io/decoder.js') as { Decoder: new (callback: unknown) => { enqueueMessage(tokens: string[]): void; process(): void } };
const decode = (tokens: string[]): [string, unknown[]][] => {
  const events: [string, unknown[]][] = [];
  const decoder = new Decoder({ get serverVersion() { return 176; }, emitEvent: (name: string, ...args: unknown[]) => events.push([name, args]), emitError: (message: string) => { throw new Error(message); } });
  decoder.enqueueMessage(tokens);
  decoder.process();
  return events;
};
const feed = (tokens: string[]) => { for (const [name, args] of decode(tokens)) records.emit(name, ...args); };
records.emit('nextValidId', 100);
records.emit('managedAccounts', 'DU1234567');
answers.managed = await gateway.managedAccounts();
// A recorded orderStatus message (id 3) for order 100 of client 3, then the openOrder identity that goes with it.
(api as Record<string, unknown>).reqAllOpenOrders = () => queueMicrotask(() => {
  feed(['3', '100', 'Filled', '4', '0', '238.5', '7100', '0', '238.5', '3', '', '0']);
  records.emit('openOrder', 100, { conId: 265598 }, { clientId: 3, account: 'DU1234567', action: 'BUY' }, {});
  records.emit('openOrder', 100, { conId: 777 }, { clientId: 9, account: 'DU1234567', action: 'SELL' }, {});
  records.emit('openOrderEnd');
});
answers.open = await gateway.openOrderStatuses();
// The SDK reports a failed request as (error, code, reqId): the wrapper must end that request with it.
const pending = gateway.contract(265598).then(() => 'answered', (error: Error) => error.message);
records.emit('error', new Error('No security definition'), 200, 1_000_000_001);
answers.errorEnds = await pending;
let writeRefused = '';
const orderId = await gateway.nextOrderId();
try { await gateway.place({ conId: 1, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' } as never, [{ orderId, action: 'BUY', orderType: 'LMT', totalQuantity: 1, lmtPrice: 1, tif: 'IOC', transmit: true, account: 'DU1234567', orderRef: 'r' }] as never); } catch (error) { writeRefused = (error as Error).message; }
// The read-only reader over the pinned adapter: the decoder shape of a completed order carries no order or client id.
(api as Record<string, unknown>).reqAccountSummary = (id: number) => queueMicrotask(() => { records.emit('accountSummary', id, 'DU1234567', 'TotalCashValue', '2500.50', 'USD'); records.emit('accountSummaryEnd', id); });
(api as Record<string, unknown>).cancelAccountSummary = () => {};
(api as Record<string, unknown>).reqPositions = () => queueMicrotask(() => { records.emit('position', 'DU1234567', { conId: 265598 }, 4, 238.5); records.emit('positionEnd'); });
(api as Record<string, unknown>).cancelPositions = () => {};
(api as Record<string, unknown>).reqCompletedOrders = () => queueMicrotask(() => {
  records.emit('completedOrder', { conId: 265598 }, { permId: 7101, account: 'DU1234567', action: 'SELL', totalQuantity: 4, filledQuantity: 4 }, { status: 'Filled' });
  records.emit('completedOrdersEnd');
});
(api as Record<string, unknown>).reqExecutions = (id: number) => queueMicrotask(() => records.emit('execDetailsEnd', id));
answers.completed = await gateway.completedOrders();
answers.summary = await readPaperSummary(gateway, 'DU1234567');
let refused = '';
try { createPaperGatewayClient(sdk.IBApi as never, { host: '127.0.0.1', port: 4001, clientId: 7, account: 'DU1234567' }); } catch (error) { refused = (error as Error).message; }
console.log(JSON.stringify({
  connects,
  missingEvents: LISTENED_EVENTS.filter(event => !eventNames.includes(event)),
  missingMethods: USED_METHODS.filter(method => typeof records[method] !== 'function'),
  connected: (api as unknown as { isConnected: boolean }).isConnected,
  answers, refused, writeRefused,
}));
process.exit(0);
