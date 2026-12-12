// Copies one LLM provider key from its environment variable into Windows Credential Manager:
//   npm run keys:store-llm -- openai              (OPENAI_API_KEY)
//   npm run keys:store-llm -- xai                 (XAI_API_KEY)
//   npm run keys:store-llm -- google              (GEMINI_API_KEY)
//   npm run keys:store-llm -- anthropic-api       (ANTHROPIC_API_KEY)
//   npm run keys:store-llm -- openai-compatible <endpoint>   (LLM_API_KEY)
// Prints the entry name only, never the key.
import { Entry } from '../src/keyring.ts';
import { COMPATIBLE_KEY_ENV, copyLlmKey, LLM_KEY_ENTRIES, LLM_KEY_ENV } from '../src/secrets.ts';
import type { KeyedProvider } from '../src/secrets.ts';

const [provider, endpoint] = process.argv.slice(2);
const known = [...Object.keys(LLM_KEY_ENTRIES), 'openai-compatible'];
if (!provider || !known.includes(provider) || (provider === 'openai-compatible' && !endpoint)) {
  console.error(`Usage: npm run keys:store-llm -- <${known.join('|')}> [endpoint]`);
  process.exit(1);
}
const envName = provider === 'openai-compatible' ? COMPATIBLE_KEY_ENV : LLM_KEY_ENV[provider as KeyedProvider];
let result;
try {
  result = copyLlmKey(Entry, process.env[envName], provider as KeyedProvider | 'openai-compatible', endpoint);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
if (result.code !== 0) {
  console.error(result.message);
  process.exit(result.code);
}
console.log(result.message);
