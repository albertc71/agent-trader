import { readLlmKey } from '../secrets.ts';
import type { EntryConstructor } from '../secrets.ts';
import type { Route } from './config.ts';

export function credentialKeyReader(Entry: EntryConstructor): (route: Route) => string | null {
  return (route) => {
    if (route.provider === 'claude-cli') return null;
    return readLlmKey(Entry, route.provider, route.endpoint);
  };
}
