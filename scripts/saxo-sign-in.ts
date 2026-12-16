// Signs in to Saxo UK once, in your own browser, and confirms the account:
//   npm run saxo:sign-in -- sim <AccountKey> [AccountSubType]
//   npm run saxo:sign-in -- live <AccountKey> [AccountSubType]
// It prints the Saxo authorize URL; open it yourself and sign in on Saxo's page. Nothing types your
// password or drives the browser, and no password is stored. After the redirect arrives on the
// loopback listener the tokens go to the key store, /port/v1/clients/me and /port/v1/accounts/me are
// compared with the AccountKey and AccountSubType you gave. Trading resumes only when the engine
// then reconciles its order journal and confirms the session.
import { join } from 'node:path';
import { Entry } from '../src/keyring.ts';
import { createSaxoTransport } from '../src/broker/adapters/saxo/transport.ts';
import { createSaxoSession } from '../src/broker/adapters/saxo/session.ts';
import { createFileNotifier } from '../src/broker/adapters/saxo/session-alert.ts';
import { SAXO_SIM_DEFAULTS } from '../src/broker/adapters/saxo/venue.ts';

const [environment, accountKey, accountSubType] = process.argv.slice(2);
if ((environment !== 'sim' && environment !== 'live') || !accountKey) {
  console.error('Usage: npm run saxo:sign-in -- <sim|live> <AccountKey> [AccountSubType]');
  process.exit(1);
}
const dataDir = environment === 'sim' ? SAXO_SIM_DEFAULTS.dataDir : 'data-saxo-live';
try {
  const session = createSaxoSession({
    environment,
    Entry,
    accountKey,
    ...(accountSubType ? { accountSubType } : {}),
    send: createSaxoTransport({ environment }),
    notifier: createFileNotifier({ file: env => join(dataDir.startsWith('/') ? dataDir : join(process.cwd(), dataDir), `saxo-${env}-alert.json`) }),
    present: url => console.log(`Open this address in your browser and sign in to Saxo:\n${url}`),
  });
  await session.signIn();
  const account = await session.verifyAccount();
  if (!account.ok) {
    console.error(`Signed in, but trading stays off: ${account.reason}`);
    process.exitCode = 3;
  } else {
    console.log('Signed in and the account matches. Trading stays off until the engine reconciles its order journal and confirms the session.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Saxo sign-in failed');
  process.exitCode = 1;
}
