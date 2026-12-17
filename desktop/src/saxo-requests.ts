import { SAXO_AUTH_ORIGIN } from '../../src/broker/adapters/saxo/venue.ts';

export const SAXO_MODES = ['sim', 'live'] as const;
export type SaxoMode = typeof SAXO_MODES[number];
export const SAXO_AUTHORIZE = {
  sim: `${SAXO_AUTH_ORIGIN.sim}/authorize`,
  live: `${SAXO_AUTH_ORIGIN.live}/authorize`,
} as const;
export const saxoHaltMarker = (mode: SaxoMode, owner: string | null) =>
  `desktop-saxo-${mode}-${owner === null ? 'recorded' : `configured-${owner}`}-halt-owed`;
export const saxoMode = (value: unknown): value is SaxoMode => value === 'sim' || value === 'live';

export function saxoHaltTarget(input: unknown): SaxoMode | null {
  if (!input || typeof input !== 'object') return null;
  const { mode, command } = input as Record<string, unknown>;
  return command === 'halt' && saxoMode(mode) ? mode : null;
}

export const SAXO_COMMANDS = ['start', 'confirm-feed', 'halt', 'resume', 'flatten', 'approval', 'accept-disclaimer', 'dismiss-disclaimer'] as const;
type Command = typeof SAXO_COMMANDS[number];
export type SaxoHandlers = Record<Command, (payload: Record<string, unknown>) => unknown>;

export function dispatchSaxo(engines: Record<SaxoMode, SaxoHandlers>, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Choose a Saxo engine and action.');
  const payload = input as Record<string, unknown>;
  const { mode, command } = payload;
  if (!saxoMode(mode)) throw new Error('Unknown Saxo engine.');
  if (!SAXO_COMMANDS.includes(command as Command)) throw new Error('Unknown Saxo action.');
  if (command === 'approval' && mode !== 'live') throw new Error('Saxo Sim does not take Live order approvals.');
  return engines[mode][command as Command](payload);
}

// Nothing supplied by the renderer becomes a browser destination, including query parameters.
// The recorder substitutes its own PKCE server for this already-checked authorize request.
export function openSaxoAuthorize(input: unknown, open: (mode: SaxoMode, endpoint: string) => unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Choose a Saxo sign-in.');
  const { mode, endpoint } = input as Record<string, unknown>;
  if (!saxoMode(mode) || endpoint !== SAXO_AUTHORIZE[mode]) throw new Error('Saxo sign-in endpoint refused.');
  return open(mode, SAXO_AUTHORIZE[mode]);
}

// The worker supplies these PKCE values; a renderer can only ask for the named engine's sign-in.
export function launchSaxoBrowser(mode: SaxoMode, requested: unknown, open: (url: string) => Promise<void>) {
  const endpoint = SAXO_AUTHORIZE[mode];
  if (typeof requested !== 'string' || !requested.startsWith(`${endpoint}?`) || /[#\r\n\t]/.test(requested)) {
    throw new Error('Saxo browser destination refused.');
  }
  const url = new URL(requested);
  const parameters = url.searchParams;
  if ([...parameters].length !== 6 || parameters.get('response_type') !== 'code' ||
      parameters.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(parameters.get('code_challenge') ?? '') ||
      !/^[A-Za-z0-9_-]{32}$/.test(parameters.get('state') ?? '') || !parameters.get('client_id') ||
      !/^http:\/\/localhost:[1-9][0-9]{0,4}\/agent-trader$/.test(parameters.get('redirect_uri') ?? '')) {
    throw new Error('Saxo browser sign-in parameters refused.');
  }
  return open(url.href);
}
