import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireEngineLock } from '../loop/engine-lock.ts';

const REGISTRY = 'feed-copies.json';
const DISABLED = 'feed-purged';

export function openFeedCopyRegistry(dataDir: string) {
  const root = resolve(dataDir);
  const folder = resolve(root, 'feed-data');
  const manifest = resolve(root, REGISTRY);
  const disabled = resolve(root, DISABLED);
  mkdirSync(folder, { recursive: true });
  if (lstatSync(folder).isSymbolicLink()) throw new Error('Feed data folder cannot be a symbolic link');

  function target(name: string): string {
    if (!name || isAbsolute(name) || name.split(/[\\/]/).some(part => part === '.' || part === '..' || !/^[A-Za-z0-9._-]+$/.test(part))) throw new TypeError('Feed copy must be a relative file name');
    const path = resolve(folder, name);
    const part = relative(folder, path);
    if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) throw new TypeError('Feed copy must stay in the feed data folder');
    let current = folder;
    for (const component of part.split(sep)) {
      current = resolve(current, component);
      try {
        if (lstatSync(current).isSymbolicLink()) throw new Error('Feed copies cannot use symbolic links');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return path;
  }

  function list(): string[] {
    let raw: string;
    try {
      if (lstatSync(manifest).isSymbolicLink()) throw new Error('Feed copy registry cannot be a symbolic link');
      raw = readFileSync(manifest, 'utf8');
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) throw new Error('Unreadable feed copy registry');
    for (const name of parsed) target(name);
    return [...new Set((parsed as string[]).map(name => name.replace(/\\/g, '/')))];
  }

  function save(names: string[]) {
    const temp = resolve(root, `.${REGISTRY}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(names), { encoding: 'utf8', flag: 'wx' });
      renameSync(temp, manifest);
    } finally { rmSync(temp, { force: true }); }
  }

  function isDisabled(): boolean {
    try { lstatSync(disabled); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  }

  function register(name: string): string {
    if (isDisabled()) throw new Error('Licensed feed copies are disabled after purge');
    name = name.replace(/\\/g, '/');
    const path = target(name);
    const names = list();
    if (!names.includes(name)) save([...names, name]);
    mkdirSync(dirname(path), { recursive: true });
    return path;
  }

  function knownEngineFiles(): Set<string> {
    return new Set([
      REGISTRY, DISABLED, 'feed-account-purged', 'feed-policy.json', 'feed-deployment-bindings.json', 'engine.lock', 'engine.lock.pid', 'engine.lock-journal', 'HALT', 'watchdog.log', 'watchdog-restarts.json', 'desktop-halt-owed',
      // The .search files are history search's indexes of the engine's own stores, rebuilt from them.
      ...['risk.sqlite', 'market.sqlite', 'orders.sqlite', 'jev.sqlite', 'planner.sqlite', 'loop.sqlite', 'real.sqlite',
        'orders.search.sqlite', 'risk.search.sqlite', 'loop.search.sqlite', 'planner.search.sqlite']
        .flatMap(name => ['', '-wal', '-shm', '-journal'].map(suffix => name + suffix)),
    ].map(name => process.platform === 'win32' ? name.toLowerCase() : name));
  }

  function outsideFeed(): string[] {
    const known = knownEngineFiles();
    return readdirSync(root).filter(entry => {
      const path = resolve(root, entry);
      if (path === folder) return false;
      const stat = lstatSync(path);
      const name = process.platform === 'win32' ? entry.toLowerCase() : entry;
      return !stat.isFile() || !known.has(name);
    });
  }

  function inventory(): { name: string; registered: boolean }[] {
    const key = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
    const names = new Set(list().map(key));
    const found: { name: string; registered: boolean }[] = [];
    const scan = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        const path = resolve(directory, entry);
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) throw new Error('Feed data folder contains a symbolic link');
        if (stat.isDirectory()) scan(path);
        else if (stat.isFile()) {
          const name = relative(folder, path).split(sep).join('/');
          found.push({ name, registered: names.has(key(name)) });
        } else throw new Error('Feed data folder contains a non-file');
      }
    };
    scan(folder);
    for (const name of outsideFeed()) found.push({ name: `../${name}`, registered: false });
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }

  function registerExisting(name: string): void {
    name = name.replace(/\\/g, '/');
    const lock = acquireEngineLock(root);
    try {
      const path = target(name);
      if (!lstatSync(path).isFile()) throw new Error('Feed copy is not a file');
      const names = list();
      if (!names.includes(name)) save([...names, name]);
    } finally { lock.release(); }
  }

  function registerSqlite(name: string): string {
    const path = register(name);
    for (const suffix of ['-wal', '-shm', '-journal']) register(name + suffix);
    return path;
  }

  function purge(): void {
    const lock = acquireEngineLock(root);
    try {
      try {
        if (lstatSync(disabled).isSymbolicLink()) throw new Error('Purge marker cannot be a symbolic link');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      writeFileSync(disabled, 'Purge in progress.\n', { encoding: 'utf8' });
      const names = list();
      if (lstatSync(folder).isSymbolicLink()) throw new Error('Feed data folder cannot be a symbolic link');
      const paths = names.map(target);
      const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
      const registered = new Set(paths.map(key));
      const scan = (directory: string): void => {
        for (const entry of readdirSync(directory)) {
          const path = resolve(directory, entry);
          const stat = lstatSync(path);
          if (stat.isSymbolicLink()) throw new Error('Feed data folder contains a symbolic link');
          if (stat.isDirectory()) scan(path);
          else if (!stat.isFile() || !registered.has(key(path))) throw new Error('Feed data folder contains an unregistered copy');
        }
      };
      scan(folder);
      if (outsideFeed().length) throw new Error('Engine directory contains a possible unregistered backup or unknown file');
      for (const path of paths) {
        try {
          if (!lstatSync(path).isFile()) throw new Error('Registered feed copy is not a file');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      for (const path of paths) rmSync(path, { force: true });
      save([]);
      writeFileSync(disabled, 'Feed purge completed.\n', { encoding: 'utf8' });
    } finally { lock.release(); }
  }

  return { list, inventory, register, registerExisting, registerSqlite, purge, isDisabled };
}
