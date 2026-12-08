import type { Credentials } from './broker/adapters/etoro/transport.ts';
import type { Vault } from './broker/adapters/etoro/broker.ts';
import { ANTHROPIC_ENTRY, copyKey, SERVICE, storeKey, usable } from './keystore.ts';
import type { EntryConstructor } from './keystore.ts';

export {
  ANTHROPIC_ENTRY, COMPATIBLE_KEY_ENV, copyLlmKey, LLM_KEY_ENTRIES, LLM_KEY_ENV, llmKeyEntry, readLlmKey, SERVICE,
} from './keystore.ts';
export type { CopyResult, EntryConstructor, EntryLike, KeyedProvider } from './keystore.ts';

// Each eToro key comes as a public key, sent as x-api-key, and a private key, sent as x-user-key.
// The Demo Read pair serves every read and the Demo Write pair every order, so they are stored as
// two separate pairs in Windows Credential Manager under this app's own service name.
export const ENTRIES = Object.freeze({
  readApi: 'etoro-demo-read-api-key',
  readUser: 'etoro-demo-read-user-key',
  writeApi: 'etoro-demo-write-api-key',
  writeUser: 'etoro-demo-write-user-key',
});
export type EntryName = typeof ENTRIES[keyof typeof ENTRIES];

export function createVault(Entry: EntryConstructor): Vault {
  const get = (name: EntryName): string => {
    const value = new Entry(SERVICE, name).getPassword();
    if (!usable(value)) throw new Error(`Credential Manager entry ${name} is missing`);
    return value;
  };
  return Object.freeze({
    async read(): Promise<Credentials> { return { app: get(ENTRIES.readApi), user: get(ENTRIES.readUser) }; },
    async write(): Promise<Credentials> {
      const user = get(ENTRIES.writeUser);
      // Equal private keys mean one slot holds the wrong key: a write-capable key in the Read slot,
      // or the Read key misconfigured into the Write slot, which would fail every order.
      if (user === get(ENTRIES.readUser)) throw new Error('The Demo Write key must differ from the Demo Read key');
      return { app: get(ENTRIES.writeApi), user };
    },
  });
}

export interface KeySet {
  readApi: string;
  readUser: string;
  writeApi: string;
  writeUser: string;
}

// Writes all four entries, or none when any value is unusable.
export function storeKeys(Entry: EntryConstructor, keys: KeySet): EntryName[] {
  for (const field of Object.keys(ENTRIES) as (keyof KeySet)[]) {
    if (!usable(keys[field])) throw new Error(`The ${field} value is missing or has surrounding spaces`);
  }
  if (keys.readUser === keys.writeUser) throw new Error('The Demo Write key must differ from the Demo Read key');
  const written: EntryName[] = [];
  for (const field of Object.keys(ENTRIES) as (keyof KeySet)[]) {
    new Entry(SERVICE, ENTRIES[field]).setPassword(keys[field]);
    written.push(ENTRIES[field]);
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
