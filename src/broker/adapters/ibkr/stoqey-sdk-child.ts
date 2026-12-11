// Child process for stoqey-gateway.test.ts: builds the pinned SDK object the way the engine does, from an
// empty working folder, and prints what it observed. It never calls connect.
import net from 'node:net';
import { createPaperGatewayClient, LISTENED_EVENTS, USED_METHODS } from './stoqey-gateway.ts';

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
records.emit('managedAccounts', 'DU1234567');
answers.managed = await gateway.managedAccounts();
// The SDK reports a failed request as (error, code, reqId): the wrapper must end that request with it.
const pending = gateway.contract(265598).then(() => 'answered', (error: Error) => error.message);
records.emit('error', new Error('No security definition'), 200, 1_000_000_001);
answers.errorEnds = await pending;
let writeRefused = '';
try { await gateway.place({ conId: 1, symbol: 'AAPL', currency: 'USD', exchange: 'NASDAQ' } as never, [] as never); } catch (error) { writeRefused = (error as Error).message; }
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
