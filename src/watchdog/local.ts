// What the engine watchdog keeps and shows on this computer: its log, its restarts of the past hour and
// the HALT file in the engine's data folder, the London day and sessions it watches in, and the
// notification of a restart.
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { localTime } from '../market/indicators.ts';
import { inRegularHours } from '../market/sessions.ts';
import { WATCHLIST } from '../watchlist.ts';
import { MISSING_AFTER_MS, RESTART_LIMIT } from './supervisor.ts';

const MARKETS = [...new Set(WATCHLIST.map(stock => stock.market))];

export function londonDay(at: number): string {
  return localTime(new Date(at), 'Europe/London').date;
}

// Whether one of the markets the engine trades is in its regular session, holidays and early closes included.
export function inEngineSession(at: number): boolean {
  const iso = new Date(at).toISOString();
  return MARKETS.some(market => inRegularHours(market, iso));
}

export function watchdogFiles(dataDir: string) {
  const restartsPath = join(dataDir, 'watchdog-restarts.json');
  return {
    logPath: join(dataDir, 'watchdog.log'),
    haltPath: join(dataDir, 'HALT'),
    // The desktop app's HALT pressed and not yet confirmed by an engine, kept across closing the app.
    haltOwedPath: join(dataDir, 'desktop-halt-owed'),
    restartsPath,
    // The watchdog's restarts are kept as times on the wall clock, the only clock that outlasts a
    // process, and answered as milliseconds before now. A time after now, left by a clock set back since,
    // counts as now, so a restart is never counted as older than it can be.
    keptRestarts(now = Date.now()): number[] {
      let text: string;
      try {
        text = readFileSync(restartsPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const times: unknown = JSON.parse(text);
      if (!Array.isArray(times) || !times.every(time => typeof time === 'string' && !Number.isNaN(Date.parse(time)))) throw new Error(`${restartsPath} does not hold a list of times`);
      return times.map(time => Math.max(0, now - Date.parse(time)));
    },
    keepRestarts(ago: number[], now = Date.now()): void {
      writeFileSync(restartsPath, `${JSON.stringify(ago.map(age => new Date(now - age).toISOString()))}\n`);
    },
    // The engine makes its data folder; a line from before it has is not kept, so a refused start leaves no folder behind.
    log(line: string): void {
      try {
        appendFileSync(join(dataDir, 'watchdog.log'), `${new Date().toISOString()} ${line}\n`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
    // A HALT file already there is left as it is: whoever switched it on keeps their reason. The engine
    // reads HALT as on when stat finds the path or cannot read it, so a link to nothing is not HALT.
    halt(reason: string): void {
      const path = join(dataDir, 'HALT');
      try {
        writeFileSync(path, `HALT switched on at ${new Date().toISOString()}: ${reason}.\n`, { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try {
          statSync(path);
        } catch (stat) {
          if ((stat as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${path} is a link to nothing, which the engine does not read as HALT`);
        }
      }
    },
  };
}

export function restartNotice(label: string, restart: number, halted: boolean): { title: string; body: string } {
  const silence = `No heartbeat for ${MISSING_AFTER_MS / 60_000} minutes.`;
  return {
    title: `agent-trader ${label} engine restarting`,
    body: halted
      ? `${silence} Restart ${restart} of ${RESTART_LIMIT} within an hour: HALT is now on and the engine is not restarted again.`
      : `${silence} Restart ${restart} of ${RESTART_LIMIT} within an hour, on the same account, data folder and port.`,
  };
}

// PowerShell's own app id: Windows shows a toast only for an app id registered with the Start menu, and
// npm start has none of its own.
const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// A Windows toast on Windows and the desktop's notification service on Linux; elsewhere the log line is
// all there is. Each answers its failure to onError rather than holding the restart.
export function notifyRestart(notice: { title: string; body: string }, onError: (message: string) => void, platform: NodeJS.Platform = process.platform): void {
  const done = (error: Error | null) => { if (error) onError(`The restart notification failed: ${error.message}`); };
  if (platform === 'win32') {
    const toast = `<toast><visual><binding template="ToastGeneric"><text>${xml(notice.title)}</text><text>${xml(notice.body)}</text></binding></visual></toast>`;
    // The toast's text is passed in the environment, so nothing in it is read as PowerShell.
    const script = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
      '$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()',
      '$xml.LoadXml($env:AGENT_TRADER_TOAST)',
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`,
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, env: { ...process.env, AGENT_TRADER_TOAST: toast } }, done);
  } else if (platform === 'linux') {
    execFile('notify-send', ['--app-name=agent-trader', '--urgency=critical', notice.title, notice.body], done);
  }
}
