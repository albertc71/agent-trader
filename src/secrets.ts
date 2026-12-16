import type { Credentials } from './broker/adapters/etoro/transport.ts';
import type { Vault } from './broker/adapters/etoro/broker.ts';
import { ANTHROPIC_ENTRY, copyKey, KEY_STORE, SERVICE, storeKey, usable } from './keystore.ts';
import type { EntryConstructor } from './keystore.ts';
import type { Environment } from './environment.ts';

export {
  ANTHROPIC_ENTRY, COMPATIBLE_KEY_ENV, copyLlmKey, KEY_STORE, LLM_KEY_ENTRIES, LLM_KEY_ENV, llmKeyEntry, readLlmKey, SERVICE,
} from './keystore.ts';
export type { CopyResult, EntryConstructor, EntryLike, KeyedProvider } from './keystore.ts';

// Each eToro key comes as a public key, sent as x-api-key, and a private key, sent as x-user-key.
// Each account's Read pair serves every read and its Write pair every order, so each account keeps
// two separate pairs in the system's key store (keyStoreName: Credential Manager on Windows, the
// Secret Service keyring on Linux) under this app's own service name. eToro keys are read only from
// there: no environment variable stands in for one.
export const ENTRIES = Object.freeze({
  readApi: 'etoro-demo-read-api-key',
  readUser: 'etoro-demo-read-user-key',
  writeApi: 'etoro-demo-write-api-key',
  writeUser: 'etoro-demo-write-user-key',
});
export const REAL_ENTRIES = Object.freeze({
  readApi: 'etoro-real-read-api-key',
  readUser: 'etoro-real-read-user-key',
  writeApi: 'etoro-real-write-api-key',
  writeUser: 'etoro-real-write-user-key',
});
export type EntryName = typeof ENTRIES[keyof typeof ENTRIES] | typeof REAL_ENTRIES[keyof typeof REAL_ENTRIES];
type EntrySet = { readonly [K in keyof KeySet]: EntryName };

export function entriesFor(environment: Environment): EntrySet {
  if (environment === 'real') return REAL_ENTRIES;
  if (environment === 'demo') return ENTRIES;
  throw new TypeError('Unknown environment');
}

const labelOf = (environment: Environment) => environment === 'real' ? 'Real' : 'Demo';

function getEntry(Entry: EntryConstructor, name: EntryName): string {
  const value = new Entry(SERVICE, name).getPassword();
  if (!usable(value)) throw new Error(`${KEY_STORE} entry ${name} is missing`);
  return value;
}

export function createVault(Entry: EntryConstructor, environment: Environment = 'demo'): Vault {
  const entries = entriesFor(environment);
  const label = labelOf(environment);
  const get = (name: EntryName) => getEntry(Entry, name);
  return Object.freeze({
    async read(): Promise<Credentials> { return { app: get(entries.readApi), user: get(entries.readUser) }; },
    async write(): Promise<Credentials> {
      const user = get(entries.writeUser);
      // Equal private keys mean one slot holds the wrong key: a write-capable key in the Read slot,
      // or the Read key misconfigured into the Write slot, which would fail every order.
      if (user === get(entries.readUser)) throw new Error(`The ${label} Write key must differ from the ${label} Read key`);
      return { app: get(entries.writeApi), user };
    },
  });
}

// A Real engine starts only when every Real key is stored and no Real private key equals a Demo
// private key: a Real key in a Demo slot, or a Demo key in a Real slot, would send one account's
// orders to the other. The private (user) keys are what eToro issues per account; the public
// application key may be the same app's on both, so it is not compared. Demo entries that are
// missing are not an error, since a person may trade Real alone.
export function checkRealKeys(Entry: EntryConstructor): void {
  for (const name of Object.values(REAL_ENTRIES)) getEntry(Entry, name);
  refuseSharedKeys(Entry, getEntry(Entry, REAL_ENTRIES.readUser), getEntry(Entry, REAL_ENTRIES.writeUser));
}

function refuseSharedKeys(Entry: EntryConstructor, readUser: string, writeUser: string): void {
  if (readUser === writeUser) throw new Error('The Real Write key must differ from the Real Read key');
  for (const name of [ENTRIES.readUser, ENTRIES.writeUser]) {
    const demo = new Entry(SERVICE, name).getPassword();
    if (usable(demo) && (demo === readUser || demo === writeUser)) throw new Error('A Real eToro private key equals a Demo eToro private key; store the Real account\'s own keys');
  }
}

export interface KeySet {
  readApi: string;
  readUser: string;
  writeApi: string;
  writeUser: string;
}

// Writes all four entries of the account, or none when any value is unusable or, for Real, when a
// private key equals a stored Demo private key.
export function storeKeys(Entry: EntryConstructor, keys: KeySet, environment: Environment = 'demo'): EntryName[] {
  const entries = entriesFor(environment);
  const label = labelOf(environment);
  for (const field of Object.keys(entries) as (keyof KeySet)[]) {
    if (!usable(keys[field])) throw new Error(`The ${field} value is missing or has surrounding spaces`);
  }
  if (keys.readUser === keys.writeUser) throw new Error(`The ${label} Write key must differ from the ${label} Read key`);
  if (environment === 'real') refuseSharedKeys(Entry, keys.readUser, keys.writeUser);
  const written: EntryName[] = [];
  for (const field of Object.keys(entries) as (keyof KeySet)[]) {
    new Entry(SERVICE, entries[field]).setPassword(keys[field]);
    written.push(entries[field]);
  }
  return written;
}

// The Finnhub key is read from FINNHUB_API_KEY when set, so a one-off run can be given it, and
// otherwise from its own key store entry. Without either, US news is not polled.
export const FINNHUB_ENTRY = 'finnhub-api-key';
export const TYPESAFE_ENTRY = 'typesafe-api-key';

function readKey(Entry: EntryConstructor, envValue: string | undefined, entryName: string): string | null {
  if (usable(envValue)) return envValue;
  const stored = new Entry(SERVICE, entryName).getPassword();
  return usable(stored) ? stored : null;
}

export const readFinnhubKey = (Entry: EntryConstructor, env: Record<string, string | undefined>) =>
  readKey(Entry, env.FINNHUB_API_KEY, FINNHUB_ENTRY);
export const storeFinnhubKey = (Entry: EntryConstructor, key: string) =>
  storeKey(Entry, FINNHUB_ENTRY, 'Finnhub', key);

export const readTypesafeKey = (Entry: EntryConstructor, env: Record<string, string | undefined>) =>
  readKey(Entry, env.TYPESAFE_API_KEY, TYPESAFE_ENTRY);
export const storeTypesafeKey = (Entry: EntryConstructor, key: string) =>
  storeKey(Entry, TYPESAFE_ENTRY, 'TypeSafe', key);

export const readAnthropicKey = (Entry: EntryConstructor, env: Record<string, string | undefined>) =>
  readKey(Entry, env.ANTHROPIC_API_KEY, ANTHROPIC_ENTRY);
export const storeAnthropicKey = (Entry: EntryConstructor, key: string) =>
  storeKey(Entry, ANTHROPIC_ENTRY, 'Anthropic API', key);

export const copyFinnhubKey = (Entry: EntryConstructor, raw: string | undefined) =>
  copyKey(Entry, raw, 'FINNHUB_API_KEY', FINNHUB_ENTRY, 'Finnhub');
export const copyTypesafeKey = (Entry: EntryConstructor, raw: string | undefined) =>
  copyKey(Entry, raw, 'TYPESAFE_API_KEY', TYPESAFE_ENTRY, 'TypeSafe');
export const copyAnthropicKey = (Entry: EntryConstructor, raw: string | undefined) =>
  copyKey(Entry, raw, 'ANTHROPIC_API_KEY', ANTHROPIC_ENTRY, 'Anthropic API');

// Saxo UK OpenAPI: one PKCE application key (its AppKey, sent as client_id) and one session record per
// environment, each in its own key store entry under this app's service. SIM and LIVE never share
// an entry. The session record holds the tokens, their expiry times and the code_verifier that the
// refresh grant must send again; no Saxo password is ever stored and no environment variable is read
// at run time. Saxo applications and tokens are issued per environment, so a LIVE value equal to a SIM
// one means a SIM credential sits in a LIVE slot.
export const SAXO_ENTRIES = Object.freeze({
  sim: Object.freeze({ appKey: 'saxo-sim-app-key', session: 'saxo-sim-session' }),
  live: Object.freeze({ appKey: 'saxo-live-app-key', session: 'saxo-live-session' }),
});
export type SaxoEnvironmentName = keyof typeof SAXO_ENTRIES;

export interface SaxoStoredSession {
  version: 1;
  // Counts writes of this record. A writer whose copy is older than the stored one is stale and must
  // adopt the stored record instead of overwriting it (the engine and the sign-in command share it).
  revision: number;
  accessToken: string;
  refreshToken: string;
  codeVerifier: string;
  // Epoch milliseconds computed from the expires_in and refresh_token_expires_in of the newest token response.
  issuedAt: number;
  expiresInSeconds: number;
  refreshExpiresInSeconds: number;
  accessExpiresAt: number;
  refreshExpiresAt: number;
  accountKey: string | null;
  // The AccountKey, AccountSubType and ClientKey the signed-in account was confirmed against; trading
  // needs it to equal the configured identity, so a changed configuration is unconfirmed.
  confirmedIdentity: string | null;
  confirmedAt: number | null;
  // Set before a refresh token is spent and cleared when the rotated record is stored. Found set on
  // load, the grant may be spent and its successor lost, so only a fresh sign-in recovers.
  rotating: boolean;
  // Why trading is paused; persisted so a restart cannot lift a pause by itself.
  pause: { reason: string; at: number } | null;
  // True from a browser sign-in until the account and journal are confirmed; kept in the store so a
  // restart between the two steps does not need a second sign-in, while a pause clears it.
  signInPending: boolean;
  lastWeeklyNoticeOn: string | null;
}

const epoch = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;

export function parseSaxoSession(raw: string | null): SaxoStoredSession | null {
  if (!usable(raw)) return null;
  let value: any;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object' || value.version !== 1) return null;
  const ok = Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    usable(value.accessToken) && usable(value.refreshToken) && usable(value.codeVerifier) &&
    epoch(value.issuedAt) && seconds(value.expiresInSeconds) && seconds(value.refreshExpiresInSeconds) &&
    epoch(value.accessExpiresAt) && epoch(value.refreshExpiresAt) &&
    (value.accountKey === null || usable(value.accountKey)) &&
    (value.confirmedIdentity === null || typeof value.confirmedIdentity === 'string') &&
    (value.confirmedAt === null || epoch(value.confirmedAt)) &&
    typeof value.rotating === 'boolean' &&
    (value.pause === null || (value.pause && typeof value.pause.reason === 'string' && epoch(value.pause.at))) &&
    typeof value.signInPending === 'boolean' &&
    (value.lastWeeklyNoticeOn === null || typeof value.lastWeeklyNoticeOn === 'string');
  return ok ? value as SaxoStoredSession : null;
}

const other = (environment: SaxoEnvironmentName): SaxoEnvironmentName => environment === 'sim' ? 'live' : 'sim';

// Every secret an environment holds, in any slot: its app key, tokens and code_verifier. SIM and LIVE
// values are issued separately, so one value found in both environments, in any slots, means a
// credential sits in the wrong environment (a SIM refresh token used as the LIVE client_id, say).
// Surrounding whitespace hides nothing. Only an absent entry is empty: one that is present but does
// not hold the whole set of secrets leaves the comparison undecided, which refuses once the fields that
// could be read have been compared.
function credentialValues(Entry: EntryConstructor, environment: SaxoEnvironmentName, candidate: { appKey?: string; session?: SaxoStoredSession } = {}): { values: string[]; unreadable: string | null } {
  const appKey = candidate.appKey ?? new Entry(SERVICE, SAXO_ENTRIES[environment].appKey).getPassword();
  let session: unknown = candidate.session;
  const text = candidate.session ? null : new Entry(SERVICE, SAXO_ENTRIES[environment].session).getPassword();
  if (typeof text === 'string') {
    try { session = JSON.parse(text.trim()); } catch { session = null; }
  }
  const fields = (session && typeof session === 'object' ? session : {}) as Record<string, unknown>;
  const present = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const tokens = [fields.accessToken, fields.refreshToken, fields.codeVerifier];
  return {
    values: [appKey, ...tokens].filter(present).map(value => value.trim()),
    unreadable: session === undefined || tokens.every(present) ? null
      : `The Saxo ${environment.toUpperCase()} session entry cannot be read, so it cannot be told apart from the other environment's; delete it and sign in again`,
  };
}

function refuseOverlap(Entry: EntryConstructor, environment: SaxoEnvironmentName, candidate: { appKey?: string; session?: SaxoStoredSession }): void {
  const there = other(environment);
  const theirs = credentialValues(Entry, there);
  const ours = credentialValues(Entry, environment, candidate);
  if (ours.values.some(value => theirs.values.includes(value))) {
    throw new Error(`A Saxo ${environment.toUpperCase()} credential equals a ${there.toUpperCase()} one; store each application's own key and sign in to each environment separately`);
  }
  const unreadable = theirs.unreadable ?? ours.unreadable;
  if (unreadable) throw new Error(unreadable);
}

export function readSaxoAppKey(Entry: EntryConstructor, environment: SaxoEnvironmentName): string {
  const name = SAXO_ENTRIES[environment].appKey;
  const value = new Entry(SERVICE, name).getPassword();
  if (!usable(value)) throw new Error(`${KEY_STORE} entry ${name} is missing`);
  return value;
}

export function storeSaxoAppKey(Entry: EntryConstructor, environment: SaxoEnvironmentName, key: string): string {
  if (usable(key)) refuseOverlap(Entry, environment, { appKey: key });
  return storeKey(Entry, SAXO_ENTRIES[environment].appKey, `Saxo ${environment.toUpperCase()} app`, key);
}

export function readSaxoSession(Entry: EntryConstructor, environment: SaxoEnvironmentName): SaxoStoredSession | null {
  return parseSaxoSession(new Entry(SERVICE, SAXO_ENTRIES[environment].session).getPassword());
}

// Writes the record and reads it back, so a key store that dropped or altered the write is noticed
// before a rotated refresh token (single use) is relied on only in memory.
export function writeSaxoSession(Entry: EntryConstructor, environment: SaxoEnvironmentName, session: SaxoStoredSession): void {
  const entry = new Entry(SERVICE, SAXO_ENTRIES[environment].session);
  const text = JSON.stringify(session);
  refuseOverlap(Entry, environment, { session });
  entry.setPassword(text);
  if (entry.getPassword() !== text) throw new Error(`${KEY_STORE} did not keep the Saxo ${environment.toUpperCase()} session`);
}

// A LIVE session starts only with its own app key and no key, token or code_verifier, in any slot,
// equal to a SIM one.
export function checkSaxoLiveSeparate(Entry: EntryConstructor): void {
  readSaxoAppKey(Entry, 'live');
  refuseOverlap(Entry, 'live', {});
}
