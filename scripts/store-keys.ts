// Copies the four eToro Demo keys from environment variables into this app's Credential Manager
// entries. It prints entry names only, never a value.
import { Entry } from '@napi-rs/keyring';
import { storeKeys } from '../src/secrets.ts';

const env = process.env;
try {
  const written = storeKeys(Entry, {
    readApi: env.ETORO_APPLICATION_KEY ?? '',
    readUser: env.ETORO_DEMO_READ_KEY ?? '',
    writeApi: env.ETORO_DEMO_WRITE_PUBLIC_KEY ?? '',
    writeUser: env.ETORO_DEMO_WRITE_PRIVATE_KEY ?? '',
  });
  console.log(`Stored ${written.length} Credential Manager entries under agent-trader: ${written.join(', ')}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Key setup failed');
  process.exitCode = 1;
}
