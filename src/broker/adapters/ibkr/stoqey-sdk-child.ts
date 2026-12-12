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
// The callbacks for managed accounts, order ids, order status, open orders, completed orders, account summary and
// errors below are produced by the pinned decoder from wire-shaped tokens. Positions, the end of an execution
// list and the other answers further down are emitted by hand in the documented shape, not decoded. The
// open-order and completed-order messages are all-zero tokens with the fields the adapter reads set at the
// positions the decoder's own read order gives them, so a change in what the pinned decoder reports for a
// field shows up here. Which of them a real Gateway sends, and when, is still unverified.
const { Decoder } = await import('@stoqey/ib/dist/core/io/decoder.js') as { Decoder: new (callback: unknown) => { enqueueMessage(tokens: string[]): void; process(): void } };
const feed = (tokens: string[]) => {
  const decoder = new Decoder({
    get serverVersion() { return 176; },
    emitEvent: (name: string, ...args: unknown[]) => records.emit(name, ...args),
    // The SDK's controller turns a decoder error into this 'error' event: (Error, code, reqId, advancedOrderReject).
    emitError: (message: string, code: number, reqId?: number, advanced?: unknown) => records.emit('error', new Error(message), code, reqId ?? -1, advanced),
  });
  decoder.enqueueMessage(tokens);
  decoder.process();
};
const message = (id: string, length: number, fields: Record<number, string>) => { const tokens = [id, ...Array<string>(length - 1).fill('0')]; for (const [at, value] of Object.entries(fields)) tokens[Number(at)] = value; return tokens; };
const openOrder = (orderId: number, conId: number, action: string, clientId: number, permId: number, status: string) => message('5', 138, { 1: String(orderId), 2: String(conId), 13: action, 14: '4', 20: 'DU1234567', 24: String(clientId), 25: String(permId), 96: status });
const completedOrder = (conId: number, action: string, permId: number, status: string) => message('101', 102, { 1: String(conId), 12: action, 13: '4', 19: 'DU1234567', 23: String(permId), 78: status, 88: '4', 96: status });
feed(['9', '1', '100']);
feed(['15', '1', 'DU1234567']);
answers.managed = await gateway.managedAccounts();
// Order 100 of client 3 and a same-numbered order of client 9, each as an orderStatus and an openOrder message.
(api as Record<string, unknown>).reqAllOpenOrders = () => queueMicrotask(() => {
  feed(['3', '100', 'Filled', '4', '0', '238.5', '7100', '0', '238.5', '3', '', '0']);
  feed(openOrder(100, 265598, 'BUY', 3, 7100, 'Filled'));
  feed(['3', '100', 'Cancelled', '0', '4', '0', '7300', '0', '0', '9', '', '0']);
  feed(openOrder(100, 777, 'SELL', 9, 7300, 'Cancelled'));
  feed(['53', '1']);
});
answers.open = await gateway.openOrderStatuses();
// The SDK reports a failed request as (error, code, reqId): the wrapper must end that request with it.
const pending = gateway.contract(265598).then(() => 'answered', (error: Error) => error.message);
feed(['4', '2', '1000000001', '200', 'No security definition', '']);
answers.errorEnds = await pending;
let writeRefused = '';
const orderId = await gateway.nextOrderId();
try { await gateway.place({ conId: 1, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' } as never, [{ orderId, action: 'BUY', orderType: 'LMT', totalQuantity: 1, lmtPrice: 1, tif: 'IOC', transmit: true, account: 'DU1234567', orderRef: 'r' }] as never); } catch (error) { writeRefused = (error as Error).message; }
// The read-only reader over the pinned adapter: the decoder shape of a completed order carries no order or client id.
(api as Record<string, unknown>).reqAccountSummary = (id: number) => queueMicrotask(() => { feed(['63', '1', String(id), 'DU1234567', 'TotalCashValue', '2500.50', 'USD']); feed(['64', '1', String(id)]); });
(api as Record<string, unknown>).cancelAccountSummary = () => {};
(api as Record<string, unknown>).reqPositions = () => queueMicrotask(() => { records.emit('position', 'DU1234567', { conId: 265598 }, 4, 238.5); records.emit('positionEnd'); });
(api as Record<string, unknown>).cancelPositions = () => {};
(api as Record<string, unknown>).reqCompletedOrders = () => queueMicrotask(() => {
  feed(completedOrder(265598, 'SELL', 7101, 'Filled'));
  feed(['102']);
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
