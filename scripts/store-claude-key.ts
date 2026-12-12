import { Entry } from '../src/keyring.ts';
import { copyAnthropicKey } from '../src/secrets.ts';

const result = copyAnthropicKey(Entry, process.env.ANTHROPIC_API_KEY);
if (result.code !== 0) {
  console.error(result.message);
  process.exit(result.code);
}
console.log(result.message);
