// The key store entries that are not broker keys: the LLM provider keys and the SEC contact
// User-Agent. Kept apart from src/secrets.ts, which also reads the eToro Write pair, so the offline
// research plane can read its own keys without importing any code that can reach a broker key.

export const SERVICE = 'agent-trader';

// The entries (src/keyring.ts) live in the key store of the system they run on: Credential Manager on
// Windows, the login Keychain on macOS, and on Linux the Secret Service keyring of the desktop session
// (such as GNOME Keyring or KWallet), which must be running and unlocked to store or read a key.
// Messages name that store, so a person on Linux is not sent looking for Credential Manager.
export function keyStoreName(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'Credential Manager';
  if (platform === 'darwin') return 'Keychain';
  return 'keyring';
}
export const KEY_STORE = keyStoreName();

export interface EntryLike {
  getPassword(): string | null;
  setPassword(value: string): void;
}
export type EntryConstructor = new (service: string, account: string) => EntryLike;

// The key store module (@napi-rs/keyring) loads when a command or an engine first asks for the key
// store, never when a recorded run starts: a recorded run reads no key, and on a Windows PC without the
// Microsoft Visual C++ runtime the module cannot load at all. It is imported, not required, so a test's
// module hooks can stand in for it. When it cannot load, every entry fails with the reason on its first
// read or write, as an unreachable keyring's do, and nothing else stops.
export async function loadKeyStore(): Promise<EntryConstructor> {
  let Native: typeof import('@napi-rs/keyring').Entry;
  try {
    ({ Entry: Native } = await import('@napi-rs/keyring'));
  } catch (error) {
    const reason = keyStoreLoadFailure(error);
    return class {
      getPassword(): string | null { throw reason; }
      setPassword(): void { throw reason; }
    };
  }
  // On Linux, @napi-rs/keyring falls back to the kernel keyring when no Secret Service answers on the
  // session bus. That keyring lives in memory only, so a key stored there would be gone after the next
  // restart while its store command still said it was stored, and a later read could find that copy
  // instead of the keyring's. Entries are pinned to the Secret Service, so a missing or unreachable
  // keyring fails instead. Windows and macOS ignore the option and keep using Credential Manager and the
  // Keychain.
  return class Entry extends Native {
    constructor(service: string, account: string) {
      super(service, account, { linux: { store: 'secret-service' } });
    }
  };
}

// Windows' text for a library that LoadLibrary cannot find (ERROR_MOD_NOT_FOUND), which libuv asks for in
// English. Said of the module's own .node file, which exists, it means a library that file imports is
// missing, but not which one. The module's Windows build imports VCRUNTIME140.dll, which neither Node nor
// Electron ships: Windows finds it where the Microsoft Visual C++ Redistributable installed it, or only by
// chance in another program's folder on Path, such as Python's. So the message names the runtime as the
// likely cause. napi-rs keeps only the message of each failed load in the chain of causes it throws, not
// their error codes.
const LIBRARY_MISSING = 'The specified module could not be found.';
const VC_REDIST_PAGE = 'https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist';

export function keyStoreLoadFailure(error: unknown, platform: NodeJS.Platform = process.platform): unknown {
  let cause = error;
  for (let depth = 0; platform === 'win32' && cause instanceof Error && depth < 16; depth++, cause = cause.cause) {
    if (cause.message.startsWith(LIBRARY_MISSING) && cause.message.includes('.node')) {
      return new Error('agent-trader reaches Credential Manager through a module that could not load, most likely because '
        + 'this computer does not have the Microsoft Visual C++ Redistributable (VCRUNTIME140.dll). '
        + `Install it from ${VC_REDIST_PAGE}, then try again.`, { cause: error });
    }
  }
  return error;
}

export function usable(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value === value.trim();
}

export function storeKey(Entry: EntryConstructor, entryName: string, label: string, key: string): string {
  if (!usable(key)) throw new Error(`The ${label} key is missing or has surrounding spaces`);
  new Entry(SERVICE, entryName).setPassword(key);
  return entryName;
}

// A program given a secret may have its output kept private, so the exit code alone must say what
// went wrong: 2 no value arrived, 3 the value has surrounding spaces (for the SEC contact, also one
// that is not a name and an address), 4 the key store write
// failed. A key kept by pasting often ends in a line break, so trailing line breaks are dropped
// before the value is checked; other surrounding spaces are still refused. No message carries the value.
export interface CopyResult { code: 0 | 2 | 3 | 4; message: string }

export function copyKey(Entry: EntryConstructor, raw: string | undefined, envName: string, entryName: string, label: string): CopyResult {
  const key = (raw ?? '').replace(/[\r\n]+$/, '');
  if (key === '') return { code: 2, message: `${envName} is empty or not set` };
  if (key !== key.trim()) return { code: 3, message: `The ${label} key has surrounding spaces` };
  try {
    return { code: 0, message: `Stored ${KEY_STORE} entry ${storeKey(Entry, entryName, label, key)} under agent-trader` };
  } catch {
    return { code: 4, message: `The ${KEY_STORE} write failed` };
  }
}

export const ANTHROPIC_ENTRY = 'anthropic-api-key';

// Keys for the provider-agnostic LLM layer. These are read from the key store only: an
// environment variable is copied in once by npm run keys:store-llm and never read at run time, so no
// key lives in a shell profile or a dotenv file.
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

// The SEC refuses www.sec.gov/Archives requests whose User-Agent names no contact (HTTP 403, seen on
// 7 Dec 2026 with the generic agent data.sec.gov accepts). The contact is the person's own choice, so
// it lives in the key store rather than the repository, and is read only to send to the SEC.
export const SEC_CONTACT_ENTRY = 'sec-contact-user-agent';
export const SEC_CONTACT_ENV = 'SEC_CONTACT_USER_AGENT';

// A name and an e-mail address on one line, as the SEC's fair-access rules ask for, such as
// "Sample Company admin@sample.example". Header injection is refused by the single-line rule.
export function parseSecContact(value: unknown): string {
  if (typeof value !== 'string' || !usable(value)) throw new Error('The SEC contact User-Agent is missing or has surrounding spaces');
  if (value.length > 200 || /[\r\n\t\x00-\x1f\x7f]/.test(value)) throw new Error('The SEC contact User-Agent must be one printable line of at most 200 characters');
  if (!/[A-Za-z]{2,}.*\s\S+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) throw new Error('The SEC contact User-Agent must be a name followed by an e-mail address');
  return value;
}

export function readSecContact(Entry: EntryConstructor): string | null {
  const stored = new Entry(SERVICE, SEC_CONTACT_ENTRY).getPassword();
  if (!usable(stored)) return null;
  return parseSecContact(stored);
}

export function copySecContact(Entry: EntryConstructor, raw: string | undefined): CopyResult {
  const value = (raw ?? '').replace(/[\r\n]+$/, '');
  if (value === '') return { code: 2, message: `${SEC_CONTACT_ENV} is empty or not set` };
  try { parseSecContact(value); } catch { return { code: 3, message: 'The SEC contact must be one line: a name followed by an e-mail address' }; }
  return copyKey(Entry, value, SEC_CONTACT_ENV, SEC_CONTACT_ENTRY, 'SEC contact');
}
