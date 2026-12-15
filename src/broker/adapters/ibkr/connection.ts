import { NotSentError } from '../../errors.ts';
import { assertGatewayEndpoint, LIVE_PORTS, PAPER_PORTS } from './endpoint.ts';
import type { GatewayMode } from './endpoint.ts';
import { createSessionSupervisor } from './session-supervisor.ts';
import type { SupervisorOptions } from './session-supervisor.ts';
import { createStoqeyGateway } from './stoqey-gateway.ts';
import type { IbApiLike } from './stoqey-gateway.ts';
import type { IbGateway } from './gateway.ts';

export type IbApiConstructor = new (options: { host: string; port: number; clientId: number }) => IbApiLike;

export interface GatewayConnectionOptions extends Pick<SupervisorOptions, 'scheduler' | 'reconfirm' | 'baseDelayMs' | 'maxDelayMs' | 'restartGraceMs' | 'handshakeTimeoutMs' | 'weeklyDay' | 'log'> {
  host?: string;
  port: number;
  mode: GatewayMode;
  clientId: number;
  account: string;
  timeoutMs?: number;
  // Lets a check point the socket at a stand-in server on an ordinary loopback port. It never opens a real
  // Gateway port, and only a paper engine may use it.
  standInPort?: boolean;
}

// The only place a socket to Gateway is opened. The endpoint is validated before the SDK object exists; the
// connection is made only by start(), which retries with backoff and holds new buys back until the account is
// reconfirmed. No credential is read or sent: Gateway's sign-in, two-factor step included, is the operator's.
export function createGatewayConnection(Api: IbApiConstructor, options: GatewayConnectionOptions) {
  const host = options.host ?? '127.0.0.1';
  if (options.standInPort) {
    if (options.mode.mode !== 'paper') throw new NotSentError('A stand-in port is for a paper engine only');
    assertGatewayEndpoint(host, PAPER_PORTS[0], options.mode);
    if ([...PAPER_PORTS, ...LIVE_PORTS].includes(options.port) || !Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new NotSentError('A stand-in port must not be one of IBKR\'s own ports');
  } else {
    assertGatewayEndpoint(host, options.port, options.mode);
  }
  if (options.mode.mode === 'live') throw new NotSentError('The live engine is not built yet; only the endpoint rule for it exists');
  if (!Number.isSafeInteger(options.clientId) || options.clientId < 0) throw new NotSentError('IBKR client id is not valid');
  const api = new Api({ host, port: options.port, clientId: options.clientId });
  const gateway: IbGateway & { handshake(): void } = createStoqeyGateway(api, { account: options.account, clientId: options.clientId, timeoutMs: options.timeoutMs });
  const connect = api.connect?.bind(api);
  const disconnect = api.disconnect?.bind(api);
  if (!connect || !disconnect) throw new NotSentError('The IBKR SDK object cannot connect');
  const supervisor = createSessionSupervisor({
    transport: { connect: () => { connect(options.clientId); }, disconnect: () => { disconnect(); } },
    expectedAccount: options.account,
    scheduler: options.scheduler, reconfirm: options.reconfirm, baseDelayMs: options.baseDelayMs, maxDelayMs: options.maxDelayMs,
    restartGraceMs: options.restartGraceMs, handshakeTimeoutMs: options.handshakeTimeoutMs, weeklyDay: options.weeklyDay, log: options.log,
  });
  let connected = false;
  api.on('connected', () => { connected = true; });
  api.on('managedAccounts', (list: string) => supervisor.onManagedAccounts(list));
  api.on('disconnected', () => { const was = connected; connected = false; if (was) supervisor.onDisconnected(); else supervisor.onConnectFailed(); });
  // Code 502 is the SDK's report of a socket that could not be opened; the rest are Gateway's own codes.
  api.on('error', (_error: unknown, code: number) => { if (code === 502 && !connected) supervisor.onConnectFailed(); else if (typeof code === 'number') supervisor.onApiError(code); });
  // Messages with no request id, such as 1100 and 1102 about Gateway's link to IBKR, reach the SDK's 'info' event, not 'error'.
  api.on('info', (_message: unknown, code: number) => { if (typeof code === 'number') supervisor.onApiError(code); });
  return Object.freeze({ gateway, supervisor });
}

export type GatewayConnection = ReturnType<typeof createGatewayConnection>;
