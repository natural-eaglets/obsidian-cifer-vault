import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ReviewError } from './transfer.ts';

export class BusyError extends ReviewError {}
export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

// Rules must never be activated by a file arriving via Obsidian Sync, Git or
// someone else's vault. Keep them, receipt metadata and locks on this device.
export async function privateDir(home = homedir()) {
  const dir = join(await realpath(home), '.cifer-obsidian');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const s = await lstat(dir);
  if (!s.isDirectory() || (process.getuid && (s.uid !== process.getuid() || (s.mode & 0o077)))) {
    throw new ReviewError('Check the ownership and privacy of ~/.cifer-obsidian.');
  }
  return dir;
}

export async function readJSON<T>(path: string, fallback: T): Promise<T> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw new Error();
      return JSON.parse(await file.readFile('utf8')) as T;
    } finally { await file.close(); }
  } catch (err) {
    if (code(err) === 'ENOENT') return fallback;
    throw new ReviewError('Could not safely read the local sync state. Check ~/.cifer-obsidian.');
  }
}

export async function saveJSON(path: string, data: unknown) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(data));
      await file.sync();
    } finally { await file.close(); }
    await rename(temp, path);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

export async function storeFor(base: string, home = homedir()) {
  const root = await realpath(resolve(base));
  const dir = await privateDir(home);
  const key = hash(root);
  return { root, rules: join(dir, key + '.folders.json'), journal: (room: string) =>
    join(dir, hash(key + '/' + room) + '.receipts.json') };
}
export type Store = Awaited<ReturnType<typeof storeFor>>;

// Both the CLI and desktop use the same lock and reload receipts inside it.
// Never let two processes start a write against the same room simultaneously.
export async function withLock<T>(path: string, work: () => Promise<T>) {
  const lock = path + '.lock';
  async function acquire() {
    const file = await open(lock, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(process.pid)); }
    finally { await file.close(); }
  }
  try { await acquire(); }
  catch (err) {
    if (code(err) !== 'EEXIST') throw err;
    const owner = await readJSON<number>(lock, 0);
    if (Number.isSafeInteger(owner) && owner > 0) {
      try { process.kill(owner, 0); }
      catch (e) {
        if (code(e) === 'ESRCH') {
          // The process exited. Only recover this particular stale lock once.
          const stale = lock + '.stale-' + owner;
          const claim = await open(stale, 'wx', 0o600);
          try {
            if (await readJSON(lock, 0) !== owner) throw new ReviewError('Sync is busy. Try again.');
            await unlink(lock);
            await acquire();
          } finally { await claim.close(); await unlink(stale); }
          return await releaseAfter();
        }
      }
    }
    throw new BusyError('Another CIFER sync is running. Wait for it to finish.');
  }
  return releaseAfter();

  async function releaseAfter() {
    try { return await work(); }
    finally { await unlink(lock); }
  }
}
