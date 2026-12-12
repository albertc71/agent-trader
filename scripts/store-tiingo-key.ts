import { Entry } from '../src/keyring.ts';
import { copyTiingoKey } from '../src/market/tiingo.ts';

const { code, message } = copyTiingoKey(Entry, process.env.TIINGO_API_KEY);
if (code === 0) console.log(message);
else console.error(message);
process.exitCode = code;
