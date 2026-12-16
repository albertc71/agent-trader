// The key store entry every key command uses, loaded as the command starts. The engine loads its own only
// when its run reads keys (src/loop/runtime.ts); see loadKeyStore for both.
import { loadKeyStore } from './keystore.ts';

export const Entry = await loadKeyStore();
