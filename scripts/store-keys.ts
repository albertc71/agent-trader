// Copies one account's four eToro keys from environment variables into this app's key store
// entries (Credential Manager on Windows, the keyring on Linux): the Demo keys by default, the Real
// keys with --env real. The variables are read only here, once; the engines read eToro keys from the
// key store alone. It prints entry names only, never a value.
import { parseArgs } from 'node:util';
import { Entry } from '../src/keyring.ts';
import { KEY_STORE, storeKeys } from '../src/secrets.ts';
import { parseEnvironment } from '../src/environment.ts';

const env = process.env;
try {
  const { values } = parseArgs({ options: { env: { type: 'string' } } });
  const environment = parseEnvironment(values.env);
  const keys = environment === 'real' ? {
    readApi: env.ETORO_REAL_READ_PUBLIC_KEY ?? '',
    readUser: env.ETORO_REAL_READ_PRIVATE_KEY ?? '',
    writeApi: env.ETORO_REAL_WRITE_PUBLIC_KEY ?? '',
    writeUser: env.ETORO_REAL_WRITE_PRIVATE_KEY ?? '',
  } : {
    readApi: env.ETORO_APPLICATION_KEY ?? '',
    readUser: env.ETORO_DEMO_READ_KEY ?? '',
    writeApi: env.ETORO_DEMO_WRITE_PUBLIC_KEY ?? '',
    writeUser: env.ETORO_DEMO_WRITE_PRIVATE_KEY ?? '',
  };
  const written = storeKeys(Entry, keys, environment);
  console.log(`Stored ${written.length} ${KEY_STORE} entries under agent-trader: ${written.join(', ')}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Key setup failed');
  process.exitCode = 1;
}
