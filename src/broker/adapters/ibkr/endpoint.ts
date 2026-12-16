import { NotSentError } from '../../errors.ts';

// IB Gateway's API ports: 4002 paper and 4001 live; Trader Workstation uses 7497 paper and 7496 live.
export const PAPER_PORTS: readonly number[] = Object.freeze([4002, 7497]);
export const LIVE_PORTS: readonly number[] = Object.freeze([4001, 7496]);

// The socket never leaves this computer: Gateway is signed in by hand on the same machine, so no remote
// address is ever a valid endpoint. Numeric forms such as 127.0.0.2 are refused too, since only the three
// names below are known to mean this computer on every platform.
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

export type GatewayMode = { mode: 'paper' } | { mode: 'live'; armed: boolean };

// The live ports are open only to an engine that was started armed, as the vision requires for any Real engine.
export function assertGatewayEndpoint(host: string, port: number, mode: GatewayMode): void {
  if (!LOOPBACK.includes(host)) throw new NotSentError('IBKR Gateway must run on this computer');
  if (mode.mode !== 'paper' && mode.mode !== 'live') throw new NotSentError('IBKR Gateway mode must be paper or live');
  if (mode.mode === 'paper') {
    if (!PAPER_PORTS.includes(port)) throw new NotSentError('IBKR port is not a paper port');
    return;
  }
  if (!LIVE_PORTS.includes(port)) throw new NotSentError('IBKR port is not a live port');
  if (mode.armed !== true) throw new NotSentError('IBKR live ports are open only to an armed live engine');
}
