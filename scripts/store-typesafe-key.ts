// Copies the TypeSafe key from TYPESAFE_API_KEY into this app's Credential Manager entry. It
// prints the entry name only, never the value; copyTypesafeKey says what each exit code means.
import { Entry } from '../src/keyring.ts';
import { copyTypesafeKey } from '../src/secrets.ts';

const { code, message } = copyTypesafeKey(Entry, process.env.TYPESAFE_API_KEY);
if (code === 0) console.log(message);
else console.error(message);
process.exitCode = code;
