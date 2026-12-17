import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileProblem, ReviewError } from './transfer.ts';

// The SDK's path-based uploader is bound to process.cwd(), which is not
// Obsidian's vault. Pin each read to the vault root and pass bytes to addFile.
export function localReader(base: string) {
  const root = realpath(base);
  return async (path: string) => {
    const blocked = new ReviewError('Cannot send “' + path + '”. Choose a saved, regular file inside this vault without links or credentials.');
    if (fileProblem(path, 1)) throw blocked;
    try {
      const dir = await root;
      const target = join(dir, ...path.split('/'));
      let parent = dir;
      for (const component of path.split('/').slice(0, -1)) {
        parent = join(parent, component);
        if (!(await lstat(parent)).isDirectory()) throw blocked;
      }
      const inside = async () => relative(target, await realpath(target)).normalize('NFC') === '' ||
        (await realpath(target)).normalize('NFC') === target.normalize('NFC');
      const stat = await lstat(target, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || fileProblem(path, Number(stat.size)) || !await inside()) throw blocked;
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const same = (s: typeof stat) => s.dev === stat.dev && s.ino === stat.ino && s.size === stat.size &&
          s.nlink === 1n && s.ctimeNs === stat.ctimeNs && s.mtimeNs === stat.mtimeNs && s.isFile();
        if (!same(await handle.stat({ bigint: true }))) throw blocked;
        const bytes = Buffer.alloc(Number(stat.size));
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw blocked;
          offset += bytesRead;
        }
        if (!same(await handle.stat({ bigint: true })) || !same(await lstat(target, { bigint: true })) || !await inside()) throw blocked;
        if (bytes.includes('PRIVATE KEY-----') || bytes.includes('PuTTY-User-Key-File-') ||
          (bytes.includes('"accessToken"') && bytes.includes('"refreshToken"')) ||
          (bytes.includes('"access_token"') && bytes.includes('"refresh_token"'))) throw blocked;
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
      } finally { await handle.close(); }
    } catch { throw blocked; }
  };
}
