// Intent: the approved adapter spec - keys live in the app's own Credential Manager entries, with the
// read and write pairs separate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVault, readFinnhubKey, storeFinnhubKey, storeKeys } from './secrets.ts';

const NAMES = ['etoro-demo-read-api-key', 'etoro-demo-read-user-key', 'etoro-demo-write-api-key', 'etoro-demo-write-user-key'];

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
  assert.deepEqual(storeKeys(Entry, KEYS), NAMES);
  assert.deepEqual([...store.keys()].sort(), NAMES.map(name => `agent-trader/${name}`));
  const vault = createVault(Entry);
  assert.deepEqual(await vault.read(), { app: 'example-public-key', user: 'example-demo-read-key' });
  assert.deepEqual(await vault.write(), { app: 'example-public-key', user: 'example-demo-write-key' });
});

test('Spec keys: a Write key equal to the Read key is refused when storing and when reading', async () => {
  const { Entry, store } = memoryEntries();
  assert.throws(() => storeKeys(Entry, { ...KEYS, writeUser: KEYS.readUser }), /must differ/);
  assert.equal(store.size, 0);
  store.set('agent-trader/etoro-demo-read-api-key', KEYS.readApi);
  store.set('agent-trader/etoro-demo-read-user-key', KEYS.readUser);
  store.set('agent-trader/etoro-demo-write-api-key', KEYS.writeApi);
  store.set('agent-trader/etoro-demo-write-user-key', KEYS.readUser);
  await assert.rejects(createVault(Entry).write(), /must differ/);
});

test('Spec keys: a missing or blank key stores nothing', () => {
  const { Entry, store } = memoryEntries();
  assert.throws(() => storeKeys(Entry, { ...KEYS, writeApi: '' }), /writeApi/);
  assert.throws(() => storeKeys(Entry, { ...KEYS, readUser: ' example-demo-read-key' }), /readUser/);
  assert.equal(store.size, 0);
});

// Intent: the approved market data part - US news uses the captain's Finnhub key; without one, news
// is skipped and market data still runs.
test('Spec Finnhub key: stored in its own agent-trader entry, read back, and an environment value wins for one run', () => {
  const { Entry, store } = memoryEntries();
  assert.equal(readFinnhubKey(Entry, {}), null);
  assert.equal(storeFinnhubKey(Entry, 'example-finnhub-key'), 'finnhub-api-key');
  assert.deepEqual([...store.keys()], ['agent-trader/finnhub-api-key']);
  assert.equal(readFinnhubKey(Entry, {}), 'example-finnhub-key');
  assert.equal(readFinnhubKey(Entry, { FINNHUB_API_KEY: 'example-run-key' }), 'example-run-key');
  assert.equal(readFinnhubKey(Entry, { FINNHUB_API_KEY: '' }), 'example-finnhub-key');
  assert.throws(() => storeFinnhubKey(Entry, ' example-finnhub-key'), /surrounding spaces/);
});
