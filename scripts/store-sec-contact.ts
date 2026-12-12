// Copies the SEC contact User-Agent (a name and an e-mail address, which www.sec.gov/Archives asks
// for) from SEC_CONTACT_USER_AGENT into this app's Credential Manager entry. It prints the entry
// name only, never the value; copySecContact says what each exit code means.
import { Entry } from '../src/keyring.ts';
import { copySecContact } from '../src/keystore.ts';

const { code, message } = copySecContact(Entry, process.env.SEC_CONTACT_USER_AGENT);
if (code === 0) console.log(message);
else console.error(message);
process.exitCode = code;