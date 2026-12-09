// Intent: the approved adapter spec - keys live in the app's own Credential Manager entries, with the
// read and write pairs separate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRealKeys, copyFinnhubKey, copyTypesafeKey, createVault, readFinnhubKey, readTypesafeKey, storeFinnhubKey, storeKeys, storeTypesafeKey } from './secrets.ts';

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

// Intent: a fix to the Finnhub key copy (see copyFinnhubKey).
test('Fix Finnhub key copy: a trailing line break is dropped, and each failure has its own exit code', () => {
  const { Entry, store } = memoryEntries();
  assert.deepEqual(copyFinnhubKey(Entry, 'example-finnhub-key\r\n'), { code: 0, message: 'Stored Credential Manager entry finnhub-api-key under agent-trader' });
  assert.equal(store.get('agent-trader/finnhub-api-key'), 'example-finnhub-key');
  assert.equal(copyFinnhubKey(Entry, undefined).code, 2);
  assert.equal(copyFinnhubKey(Entry, '\n').code, 2);
  assert.equal(copyFinnhubKey(Entry, ' example-finnhub-key').code, 3);
  assert.equal(copyFinnhubKey(Entry, 'example-finnhub-key\t').code, 3);
  assert.equal(store.get('agent-trader/finnhub-api-key'), 'example-finnhub-key');
});

test('Fix Finnhub key copy: a refused Credential Manager write exits 4 without the key in its message', () => {
  class RefusingEntry {
    constructor(_service: string, _account: string) {}
    getPassword() { return null; }
    setPassword(_value: string): void { throw new Error('write refused for example-finnhub-key'); }
  }
  const result = copyFinnhubKey(RefusingEntry, 'example-finnhub-key');
  assert.equal(result.code, 4);
  assert.doesNotMatch(result.message, /example-finnhub-key/);
});

// Intent: p4-jev fast lane - TypeSafe API key stored in Credential Manager with TYPESAFE_API_KEY override.
test('Spec TypeSafe key: stored in its own agent-trader entry, read back, and an environment value wins for one run', () => {
  const { Entry, store } = memoryEntries();
  assert.equal(readTypesafeKey(Entry, {}), null);
  assert.equal(storeTypesafeKey(Entry, 'example-typesafe-key'), 'typesafe-api-key');
  assert.deepEqual([...store.keys()], ['agent-trader/typesafe-api-key']);
  assert.equal(readTypesafeKey(Entry, {}), 'example-typesafe-key');
  assert.equal(readTypesafeKey(Entry, { TYPESAFE_API_KEY: 'example-run-key' }), 'example-run-key');
  assert.deepEqual(copyTypesafeKey(Entry, 'example-copied-key\r\n'), {
    code: 0,
    message: 'Stored Credential Manager entry typesafe-api-key under agent-trader',
  });
  assert.equal(store.get('agent-trader/typesafe-api-key'), 'example-copied-key');
  assert.equal(copyTypesafeKey(Entry, undefined).code, 2);
  assert.equal(copyTypesafeKey(Entry, ' bad').code, 3);
});

// Intent: the Real engine's goal - Real Read and Write keys get their own Credential Manager entries;
// start is refused when a Real key equals a Demo key; no environment variable overrides an eToro key.
const REAL_KEYS = { readApi: 'example-public-key', readUser: 'example-real-read-key', writeApi: 'example-public-key', writeUser: 'example-real-write-key' };
const REAL_NAMES = ['etoro-real-read-api-key', 'etoro-real-read-user-key', 'etoro-real-write-api-key', 'etoro-real-write-user-key'];

test('Spec Real keys: the Real pairs have their own entries and a Real vault reads only those', async () => {
  const { Entry, store } = memoryEntries();
  storeKeys(Entry, KEYS);
  assert.deepEqual(storeKeys(Entry, REAL_KEYS, 'real'), REAL_NAMES);
  assert.equal(store.get('agent-trader/etoro-demo-read-user-key'), 'example-demo-read-key');
  const vault = createVault(Entry, 'real');
  assert.deepEqual(await vault.read(), { app: 'example-public-key', user: 'example-real-read-key' });
  assert.deepEqual(await vault.write(), { app: 'example-public-key', user: 'example-real-write-key' });
  checkRealKeys(Entry);
});

test('Spec Real keys: a Real private key equal to a Demo private key is refused when stored and when the engine starts', () => {
  const { Entry, store } = memoryEntries();
  storeKeys(Entry, KEYS);
  assert.throws(() => storeKeys(Entry, { ...REAL_KEYS, writeUser: KEYS.writeUser }, 'real'), /equals a Demo/);
  assert.throws(() => storeKeys(Entry, { ...REAL_KEYS, readUser: KEYS.writeUser }, 'real'), /equals a Demo/);
  assert.equal(store.has('agent-trader/etoro-real-read-user-key'), false);
  // Keys put in the entries by another route are refused when the Real engine starts.
  store.set('agent-trader/etoro-real-read-api-key', 'example-public-key');
  store.set('agent-trader/etoro-real-read-user-key', KEYS.readUser);
  store.set('agent-trader/etoro-real-write-api-key', 'example-public-key');
  store.set('agent-trader/etoro-real-write-user-key', 'example-real-write-key');
  assert.throws(() => checkRealKeys(Entry), /equals a Demo/);
  store.delete('agent-trader/etoro-real-write-user-key');
  assert.throws(() => checkRealKeys(Entry), /etoro-real-write-user-key is missing/);
});

test('Spec Real keys: an eToro environment variable never takes the place of a stored key', async () => {
  const { Entry } = memoryEntries();
  storeKeys(Entry, REAL_KEYS, 'real');
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ETORO_REAL_READ_PRIVATE_KEY: 'example-variable-key', ETORO_REAL_WRITE_PRIVATE_KEY: 'example-variable-key-2', ETORO_DEMO_READ_KEY: 'example-variable-key-3' });
    assert.deepEqual(await createVault(Entry, 'real').read(), { app: 'example-public-key', user: 'example-real-read-key' });
    await assert.rejects(createVault(Entry, 'demo').read(), /etoro-demo-read-api-key is missing/);
  } finally {
    for (const key of ['ETORO_REAL_READ_PRIVATE_KEY', 'ETORO_REAL_WRITE_PRIVATE_KEY', 'ETORO_DEMO_READ_KEY']) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});