import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SaxoEnvironment } from './venue.ts';

export function ensureSaxoDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('Saxo requires a directory without links.');
}

export const saxoAccountBinding = (mode: SaxoEnvironment, accountKey: string) =>
  createHash('sha256').update(JSON.stringify(['configured-saxo', mode, accountKey])).digest('hex');

export function assertSaxoRunBinding(folder: string, configured?: { mode: SaxoEnvironment; accountKey: string }) {
  const owner = path.join(folder, 'account-owner');
  const marker = lstatSync(owner, { throwIfNoEntry: false });
  if (!configured) {
    if (marker) throw new Error('This folder belongs to a configured Saxo desktop account.');
  } else if (!marker?.isFile() || marker.nlink !== 1 || readFileSync(owner, 'utf8') !== saxoAccountBinding(configured.mode, configured.accountKey)) {
    throw new Error('Saxo refused an account folder without its original configured-account binding.');
  }
}

export function configuredSaxoStore(root: string, mode: SaxoEnvironment, accountKey: string) {
  const binding = saxoAccountBinding(mode, accountKey);
  const parent = path.join(root, 'saxo-desktop-accounts');
  ensureSaxoDirectory(parent);
  const folder = path.join(parent, `${mode}-${binding}`);
  const owner = path.join(folder, 'account-owner');
  if (!lstatSync(folder, { throwIfNoEntry: false })) {
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(owner, binding, { flag: 'wx', mode: 0o600 });
  }
  if (!lstatSync(folder).isDirectory()) throw new Error('Saxo account store must be a directory without links.');
  assertSaxoRunBinding(folder, { mode, accountKey });
  const feed = path.join(folder, 'feed-permission');
  function permitted() {
    const file = lstatSync(feed, { throwIfNoEntry: false });
    return file?.isFile() === true && file.nlink === 1 && readFileSync(feed, 'utf8') === binding;
  }
  return { folder, permitted, confirmFeed() {
    if (!permitted()) writeFileSync(feed, binding, { flag: 'wx', mode: 0o600 });
  } };
}
