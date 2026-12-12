// Copies the Finnhub key from FINNHUB_API_KEY into this app's Credential Manager entry. It prints
// the entry name only, never the value; copyFinnhubKey says what each exit code means.
import { Entry } from '../src/keyring.ts';
import { copyFinnhubKey } from '../src/secrets.ts';

const { code, message } = copyFinnhubKey(Entry, process.env.FINNHUB_API_KEY);
if (code === 0) console.log(message);
else console.error(message);
process.exitCode = code;
