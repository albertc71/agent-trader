// The key store entry every command and the engine use. On Linux, @napi-rs/keyring falls back to the
// kernel keyring when no Secret Service answers on the session bus. That keyring lives in memory only,
// so a key stored there would be gone after the next restart while its store command still said it
// was stored, and a later read could find that copy instead of the keyring's. Entries are pinned to
// the Secret Service, so a missing or unreachable keyring fails instead. Windows and macOS ignore the
// option and keep using Credential Manager and the Keychain.
import { Entry as PlatformEntry } from '@napi-rs/keyring';

export class Entry extends PlatformEntry {
  constructor(service: string, account: string) {
    super(service, account, { linux: { store: 'secret-service' } });
  }
}
