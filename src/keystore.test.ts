// Intent: the approved Phase 3 scope - Form 4 XML lives on www.sec.gov/Archives, which refuses a
// User-Agent without a contact, so the person stores their own contact once and it is sent only there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copySecContact, KEY_STORE, keyStoreName, parseSecContact, readSecContact } from './keystore.ts';

function memoryEntries() {
  const store = new Map<string, string>();
  class Entry {
    readonly key: string;
    constructor(service: string, account: string) { this.key = `${service}/${account}`; }
    getPassword() { return store.get(this.key) ?? null; }
    setPassword(value: string) { store.set(this.key, value); }
  }
  return { Entry, store };
}

test('Spec SEC contact: a name and an e-mail address are stored in their own entry and read back', () => {
  const { Entry, store } = memoryEntries();
  assert.equal(readSecContact(Entry), null);
  assert.deepEqual(copySecContact(Entry, 'Sample Company admin@sample.example\r\n'), { code: 0, message: `Stored ${KEY_STORE} entry sec-contact-user-agent under agent-trader` });
  assert.deepEqual([...store], [['agent-trader/sec-contact-user-agent', 'Sample Company admin@sample.example']]);
  assert.equal(readSecContact(Entry), 'Sample Company admin@sample.example');
});

test('Spec SEC contact: an empty value, a value with no e-mail address or a second header line stores nothing', () => {
  const { Entry, store } = memoryEntries();
  assert.equal(copySecContact(Entry, undefined).code, 2);
  assert.equal(copySecContact(Entry, 'agent-trader/0.1 (personal research tool)').code, 3);
  assert.equal(copySecContact(Entry, 'Sample admin@sample.example\r\nX-Other: 1').code, 3);
  assert.equal(store.size, 0);
  assert.throws(() => parseSecContact(' Sample admin@sample.example'), /surrounding spaces/);
});

test('Key store name: messages name Credential Manager on Windows, the Keychain on macOS and the keyring on Linux', () => {
  assert.equal(keyStoreName('win32'), 'Credential Manager');
  assert.equal(keyStoreName('darwin'), 'Keychain');
  assert.equal(keyStoreName('linux'), 'keyring');
  assert.equal(KEY_STORE, keyStoreName(process.platform));
});
