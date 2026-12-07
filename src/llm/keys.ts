import { readLlmKey } from '../secrets.ts';
import type { EntryConstructor } from '../secrets.ts';
import type { Route } from './config.ts';
import { isSubscriptionCli } from './models.ts';

export function credentialKeyReader(Entry: EntryConstructor): (route: Route) => string | null {
  return (route) => {
    if (isSubscriptionCli(route.provider)) return null;
    return readLlmKey(Entry, route.provider, route.endpoint);
  };
}
