import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

export function watchdogFiles(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  return {
    log(message: string): void {
      appendFileSync(join(dataDir, 'watchdog.log'), `${new Date().toISOString()} ${message}\n`);
    },
    halt(): void {
      writeFileSync(join(dataDir, 'HALT'), 'Watchdog restart limit reached.\n', { flag: 'a' });
    },
  };
}

export function notifyWindows(environment: 'demo' | 'real', onError: (message: string) => void): void {
  if (process.platform !== 'win32') return;
  const script = `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null; $xml = [Windows.Data.Xml.Dom.XmlDocument]::new(); $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>agent-trader</text><text>The ${environment === 'real' ? 'Real' : 'Demo'} engine stopped responding and is restarting.</text></binding></visual></toast>'); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('agent-trader').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, error => { if (error) onError(`Windows notification failed: ${error.message}`); });
}
