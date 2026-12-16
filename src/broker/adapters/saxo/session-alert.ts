// How a paused Saxo session reaches the person: a small alert file the desktop reads (so its banner
// shows "Sign in to Saxo UK" while the session needs them) and an operating-system notification.
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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

export type RunCommand = (file: string, args: string[]) => void;

const runDetached: RunCommand = (file, args) => {
  execFile(file, args, { timeout: 10_000 }, () => undefined);
};

// Arguments go in an array with no shell, and the texts are fixed strings, never Saxo's words.
export function osNotificationCommand(platform: NodeJS.Platform, title: string, message: string): [string, string[]] | null {
  if (platform === 'linux') return ['notify-send', ['--app-name=agent-trader', title, message]];
  if (platform === 'darwin') return ['osascript', ['-e', `display notification "${message}" with title "${title}"`]];
  if (platform === 'win32') return ['msg', ['*', '/TIME:60', `${title}: ${message}`]];
  return null;
}

export function createFileNotifier({ file, run = runDetached, platform = process.platform }: {
  file: (environment: SaxoEnvironment) => string;
  run?: RunCommand;
  platform?: NodeJS.Platform;
}): SaxoSessionNotifier {
  function notify(message: string) {
    const command = osNotificationCommand(platform, SIGN_IN_TITLE, message);
    if (!command) return;
    try { run(command[0], command[1]); } catch { /* the alert file still carries it */ }
  }
  return {
    alert(alert) {
      const path = file(alert.environment);
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.tmp`;
      writeFileSync(temp, JSON.stringify(alert));
      renameSync(temp, path);
      notify('Saxo trading is paused until you sign in again');
    },
    clear(environment) { rmSync(file(environment), { force: true }); },
    notice(_environment, message) { notify(message); },
  };
}
