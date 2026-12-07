import type { Credentials } from './broker/adapters/etoro/transport.ts';
import type { Vault } from './broker/adapters/etoro/broker.ts';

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
export const TYPESAFE_ENTRY = 'typesafe-api-key';
export const ANTHROPIC_ENTRY = 'anthropic-api-key';

function readKey(Entry: EntryConstructor, envValue: string | undefined, entryName: string): string | null {
  if (usable(envValue)) return envValue;
  const stored = new Entry(SERVICE, entryName).getPassword();
  return usable(stored) ? stored : null;
}

function storeKey(Entry: EntryConstructor, entryName: string, label: string, key: string): string {
  if (!usable(key)) throw new Error(`The ${label} key is missing or has surrounding spaces`);
  new Entry(SERVICE, entryName).setPassword(key);
  return entryName;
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

// A program given a secret may have its output kept private, so the exit code alone must say what
// went wrong: 2 no value arrived, 3 the value has surrounding spaces, 4 the Credential Manager write
// failed. A key kept by pasting often ends in a line break, so trailing line breaks are dropped
// before the value is checked; other surrounding spaces are still refused. No message carries the value.
export interface CopyResult { code: 0 | 2 | 3 | 4; message: string }

function copyKey(Entry: EntryConstructor, raw: string | undefined, envName: string, entryName: string, label: string): CopyResult {
  const key = (raw ?? '').replace(/[\r\n]+$/, '');
  if (key === '') return { code: 2, message: `${envName} is empty or not set` };
  if (key !== key.trim()) return { code: 3, message: `The ${label} key has surrounding spaces` };
  try {
    return { code: 0, message: `Stored Credential Manager entry ${storeKey(Entry, entryName, label, key)} under agent-trader` };
  } catch {
    return { code: 4, message: 'The Credential Manager write failed' };
  }
}

export const copyFinnhubKey = (Entry: EntryConstructor, raw: string | undefined) =>
  copyKey(Entry, raw, 'FINNHUB_API_KEY', FINNHUB_ENTRY, 'Finnhub');
export const copyTypesafeKey = (Entry: EntryConstructor, raw: string | undefined) =>
  copyKey(Entry, raw, 'TYPESAFE_API_KEY', TYPESAFE_ENTRY, 'TypeSafe');
export const copyAnthropicKey = (Entry: EntryConstructor, raw: string | undefined) =>
  copyKey(Entry, raw, 'ANTHROPIC_API_KEY', ANTHROPIC_ENTRY, 'Anthropic API');

// Keys for the provider-agnostic LLM layer. Unlike the entries above, these are read from Credential
// Manager only: an environment variable is copied in once by npm run keys:store-llm and never read
// at run time, so no key lives in a shell profile or a dotenv file.
export const LLM_KEY_ENTRIES = Object.freeze({
  'anthropic-api': ANTHROPIC_ENTRY,
  openai: 'openai-api-key',
  xai: 'xai-api-key',
  google: 'google-api-key',
});
export type KeyedProvider = keyof typeof LLM_KEY_ENTRIES;

export const LLM_KEY_ENV = Object.freeze({
  'anthropic-api': 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  xai: 'XAI_API_KEY',
  google: 'GEMINI_API_KEY',
});
export const COMPATIBLE_KEY_ENV = 'LLM_API_KEY';

const ENDPOINT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

export function llmKeyEntry(provider: KeyedProvider | 'openai-compatible', endpoint?: string): string {
  if (provider === 'openai-compatible') {
    if (!endpoint || !ENDPOINT_NAME.test(endpoint)) throw new Error('An OpenAI-compatible key needs its endpoint name');
    return `openai-compatible-${endpoint}-api-key`;
  }
  if (!Object.hasOwn(LLM_KEY_ENTRIES, provider)) throw new Error(`No key entry for provider ${provider}`);
  return LLM_KEY_ENTRIES[provider];
}

export function readLlmKey(Entry: EntryConstructor, provider: KeyedProvider | 'openai-compatible', endpoint?: string): string | null {
  const stored = new Entry(SERVICE, llmKeyEntry(provider, endpoint)).getPassword();
  return usable(stored) ? stored : null;
}

export function copyLlmKey(Entry: EntryConstructor, raw: string | undefined, provider: KeyedProvider | 'openai-compatible', endpoint?: string): CopyResult {
  const envName = provider === 'openai-compatible' ? COMPATIBLE_KEY_ENV : LLM_KEY_ENV[provider];
  const label = provider === 'openai-compatible' ? `OpenAI-compatible ${endpoint}` : provider;
  return copyKey(Entry, raw, envName, llmKeyEntry(provider, endpoint), label);
}
