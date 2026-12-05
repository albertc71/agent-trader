// Intent: the approved adapter spec - keys live in the app's own Credential Manager entries, with the
// read and write pairs separate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVault, storeKeys, SERVICE, ENTRIES } from './secrets.ts';

// Credential Manager stand-in: one map per run, keyed by service and entry name.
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

const KEYS = { readApi: 'example-public-key', readUser: 'example-demo-read-key', writeApi: 'example-public-key', writeUser: 'example-demo-write-key' };

test('Spec keys: the four keys go into agent-trader entries and come back as a read pair and a write pair', async () => {
  const { Entry, store } = memoryEntries();
  assert.deepEqual(storeKeys(Entry, KEYS), Object.values(ENTRIES));
  assert.deepEqual([...store.keys()].sort(), Object.values(ENTRIES).map(name => `${SERVICE}/${name}`).sort());
  const vault = createVault(Entry);
  assert.deepEqual(await vault.read(), { app: 'example-public-key', user: 'example-demo-read-key' });
  assert.deepEqual(await vault.write(), { app: 'example-public-key', user: 'example-demo-write-key' });
});

test('Spec keys: a Write key equal to the Read key is refused when storing and when reading', async () => {
  const { Entry, store } = memoryEntries();
  assert.throws(() => storeKeys(Entry, { ...KEYS, writeUser: KEYS.readUser }), /must differ/);
  assert.equal(store.size, 0);
  store.set(`${SERVICE}/${ENTRIES.readApi}`, KEYS.readApi);
  store.set(`${SERVICE}/${ENTRIES.readUser}`, KEYS.readUser);
  store.set(`${SERVICE}/${ENTRIES.writeApi}`, KEYS.writeApi);
  store.set(`${SERVICE}/${ENTRIES.writeUser}`, KEYS.readUser);
  await assert.rejects(createVault(Entry).write(), /must differ/);
});

test('Spec keys: a missing or blank key stores nothing', () => {
  const { Entry, store } = memoryEntries();
  assert.throws(() => storeKeys(Entry, { ...KEYS, writeApi: '' }), /writeApi/);
  assert.throws(() => storeKeys(Entry, { ...KEYS, readUser: ' example-demo-read-key' }), /readUser/);
  assert.equal(store.size, 0);
});
