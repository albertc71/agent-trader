import type { Credentials } from './broker/transport.ts';
import type { Vault } from './broker/etoro.ts';

// Each eToro key comes as a public key, sent as x-api-key, and a private key, sent as x-user-key.
// The Demo Read pair serves every read and the Demo Write pair every order, so they are stored as
// two separate pairs in Windows Credential Manager under this app's own service name.
export const SERVICE = 'agent-trader';
export const ENTRIES = Object.freeze({
  readApi: 'etoro-demo-read-api-key',
  readUser: 'etoro-demo-read-user-key',
  writeApi: 'etoro-demo-write-api-key',
  writeUser: 'etoro-demo-write-user-key',
});
export type EntryName = typeof ENTRIES[keyof typeof ENTRIES];

export interface EntryLike {
  getPassword(): string | null;
  setPassword(value: string): void;
}
export type EntryConstructor = new (service: string, account: string) => EntryLike;

function usable(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value === value.trim();
}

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

export function readFinnhubKey(Entry: EntryConstructor, env: Record<string, string | undefined>): string | null {
  if (usable(env.FINNHUB_API_KEY)) return env.FINNHUB_API_KEY;
  const stored = new Entry(SERVICE, FINNHUB_ENTRY).getPassword();
  return usable(stored) ? stored : null;
}

export function storeFinnhubKey(Entry: EntryConstructor, key: string): string {
  if (!usable(key)) throw new Error('The Finnhub key is missing or has surrounding spaces');
  new Entry(SERVICE, FINNHUB_ENTRY).setPassword(key);
  return FINNHUB_ENTRY;
}
