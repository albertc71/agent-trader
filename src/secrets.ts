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
// otherwise from its own Credential Manager entry. Without either, US news is not polled.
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
