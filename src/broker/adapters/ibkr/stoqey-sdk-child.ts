// Child process for stoqey-gateway.test.ts: builds the pinned SDK object the way the engine does, from an
// empty working folder, and prints what it observed. It never calls connect.
import net from 'node:net';
import { createPaperGatewayClient, LISTENED_EVENTS, USED_METHODS } from './stoqey-gateway.ts';

let connects = 0;
for (const name of ['connect', 'createConnection'] as const) {
  const original = (net as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
  (net as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { connects += 1; return original(...args); };
}
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) { connects += 1; return (original as (...rest: unknown[]) => net.Socket).apply(this, args); } as typeof original;

const sdk = await import('@stoqey/ib');
const { api, gateway } = createPaperGatewayClient(sdk.IBApi as never, { host: '127.0.0.1', port: 4002, clientId: 7, timeoutMs: 100 });
const eventNames = Object.values(sdk.EventName) as string[];
const records = api as unknown as Record<string, unknown> & { emit(event: string, ...args: unknown[]): boolean };
const answers: Record<string, unknown> = {};
records.emit('managedAccounts', 'DU1234567');
answers.managed = await gateway.managedAccounts();
// The SDK reports a failed request as (error, code, reqId): the wrapper must end that request with it.
const pending = gateway.contract(265598).then(() => 'answered', (error: Error) => error.message);
records.emit('error', new Error('No security definition'), 200, 1001);
answers.errorEnds = await pending;
let refused = '';
try { createPaperGatewayClient(sdk.IBApi as never, { host: '127.0.0.1', port: 4001, clientId: 7 }); } catch (error) { refused = (error as Error).message; }
console.log(JSON.stringify({
  connects,
  missingEvents: LISTENED_EVENTS.filter(event => !eventNames.includes(event)),
  missingMethods: USED_METHODS.filter(method => typeof records[method] !== 'function'),
  connected: (api as unknown as { isConnected: boolean }).isConnected,
  answers, refused,
}));
process.exit(0);
