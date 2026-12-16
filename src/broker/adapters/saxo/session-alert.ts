// How a paused Saxo session reaches the person: a small alert file the desktop reads (so its banner
// shows "Sign in to Saxo UK" while the session needs them) and an operating-system notification.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { notifyRestart } from '../../../watchdog/local.ts';
import type { SaxoEnvironment } from './venue.ts';

export const SIGN_IN_TITLE = 'Sign in to Saxo UK';

export interface SaxoSessionAlert {
  environment: SaxoEnvironment;
  title: typeof SIGN_IN_TITLE;
  reason: string;
  at: number;
}

export interface SaxoSessionNotifier {
  alert(alert: SaxoSessionAlert): void;
  clear(environment: SaxoEnvironment): void;
  // A notification only, such as the weekly Monday sign-in notice.
  notice(environment: SaxoEnvironment, message: string): void;
}

export type Notify = (notice: { title: string; body: string }, onError: (message: string) => void) => void;

// The operator-local notification the engine watchdog already uses: a Windows toast or the Linux
// notification service, shown only on this computer's own desktop.
const defaultNotify: Notify = (notice, onError) => notifyRestart(notice, onError);

export function createFileNotifier({ file, notify = defaultNotify }: {
  file: (environment: SaxoEnvironment) => string;
  notify?: Notify;
}): SaxoSessionNotifier {
  // The two channels are independent: a file that cannot be written must not hide the notification, and
  // the other way round. A notification failure is swallowed here; a file failure reaches the session, which keeps the pause without the alert.
  function tell(body: string) {
    try { notify({ title: SIGN_IN_TITLE, body }, () => undefined); } catch { /* the alert file still carries it */ }
  }
  return {
    alert(alert) {
      tell('Saxo trading is paused until you sign in again');
      const path = file(alert.environment);
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.tmp`;
      writeFileSync(temp, JSON.stringify(alert));
      renameSync(temp, path);
    },
    clear(environment) { rmSync(file(environment), { force: true }); },
    notice(_environment, message) { tell(message); },
  };
}
