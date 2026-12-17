import type { BigIntStats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileProblem, isNote, ReviewError, supported } from './transfer.ts';

export type Source = { folder: string; identity: string; attachments: boolean };
export type Candidate = { path: string; stamp: string; size: number; mtime: number };
export type Scan = { files: Candidate[]; skipped: number };

export function validFolder(folder: string) {
  return typeof folder === 'string' && folder !== '' && !fileProblem(folder + '/check.md', 1);
}
const missing = () => new ReviewError('The selected folder moved, was replaced or is unavailable. Choose it again.');

export async function selectSource(root: string, folder: string, attachments: boolean): Promise<Source> {
  if (!validFolder(folder)) throw new ReviewError('Select a visible subfolder inside the vault. The vault root cannot be synced.');
  let parent = root;
  let identity = '';
  try {
    for (const part of ['', ...folder.split('/')]) {
      parent = join(parent, part);
      const s = await lstat(parent, { bigint: true });
      if (!s.isDirectory()) throw missing();
      identity += '/' + s.dev + ':' + s.ino + ':' + s.birthtimeNs;
    }
    if ((await realpath(parent)).normalize('NFC') !== parent.normalize('NFC')) throw missing();
  } catch { throw missing(); }
  return { folder, identity, attachments };
}
export async function confirmSource(root: string, source: Source) {
  const actual = await selectSource(root, source.folder, source.attachments);
  if (actual.identity !== source.identity) throw missing();
}

const stamp = (s: BigIntStats) => [s.dev, s.ino, s.mtimeNs, s.ctimeNs, s.size].join('/');
export async function unchanged(root: string, file: Candidate) {
  try {
    const s = await lstat(join(root, file.path), { bigint: true });
    return s.isFile() && s.nlink === 1n && file.stamp === stamp(s);
  } catch { return false; }
}

export async function scan(root: string, source: Source, signal?: AbortSignal): Promise<Scan> {
  await confirmSource(root, source);
  const result: Scan = { files: [], skipped: 0 };
  async function walk(dir: string) {
    signal?.throwIfAborted();
    const absolute = join(root, dir);
    if (!(await lstat(absolute)).isDirectory() ||
        (await realpath(absolute)).normalize('NFC') !== absolute.normalize('NFC')) throw missing();
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const path = dir + '/' + entry.name;
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (validFolder(path)) await walk(path);
        continue;
      }
      if (!entry.isFile() || !(source.attachments ? supported.test(path) : isNote(path))) continue;
      const s = await lstat(join(root, path), { bigint: true });
      if (!s.isFile() || s.nlink !== 1n || fileProblem(path, Number(s.size))) {
        result.skipped++;
        continue;
      }
      result.files.push({ path, size: Number(s.size), mtime: Number(s.mtimeMs), stamp: stamp(s) });
    }
  }
  await walk(source.folder);
  await confirmSource(root, source);
  result.files.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}
