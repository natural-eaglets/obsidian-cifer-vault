import { createHash } from 'node:crypto';
import type { AvailableRoom, RoomList, VaultClient, UploadReceipt } from '@cifer-security/vault';

export const LIMIT = 50 * 1024 * 1024;
export const supported = /\.(md|pdf|jpe?g|png|webp|gif|heic|avif|bmp|tiff?|docx?|xlsx?|pptx?|rtf|txt|csv|tsv|mp3|wav|ogg|flac|m4a|mp4|mov|webm|mkv|m4v)$/i;
export const isNote = (path: string) => /\.md$/i.test(path);
export type Choice = { path: string; size: number; selected: boolean; problem?: string };
export type Review = { path: string; name: string; size: number; sha256: string };
export type Read = (path: string) => Promise<Uint8Array>;
type Client = Pick<VaultClient, 'listRooms' | 'listFiles' | 'addFile'>;
export class ReviewError extends Error {}
export const fingerprint = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const compareName = (s: string) => s.normalize('NFC').toLowerCase();
export const fileName = (path: string) => path.split('/').pop()!;
export const isId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

export function writable(list: RoomList): AvailableRoom[] {
  return list.rooms.filter((r): r is AvailableRoom =>
    r.available !== false && r.can_add_files === true && !r.archived && isId(r.id));
}

export function fileProblem(path: string, size: number): string | undefined {
  if (!supported.test(path) || path.split('/').some(part =>
    !part || part.startsWith('.') || /[\p{Cc}\p{Bidi_Control}\\:]/u.test(part) ||
    /^(passwords?|secrets?|credentials?|private[_-]?key|api[_-]?keys?|tokens?|id_rsa)([._-]|$)/i.test(part))) return 'Protected or unsupported file';
  if (fileName(path).length > 180) return 'Name exceeds 180 characters';
  if (!Number.isSafeInteger(size) || size < 1) return 'Empty file';
  if (size > LIMIT) return 'Over 50 MB';
}

// Files land at the top of the chosen room. Never replace a file, and show any
// renamed copies before confirmation. Link text in the Markdown stays intact.
export function copyName(path: string, existing: Set<string>): string {
  const original = fileName(path).replace(/\s+/g, ' ').trim();
  const dot = original.lastIndexOf('.');
  let name = original;
  for (let i = 2; existing.has(compareName(name)); ++i) {
    const suffix = ' (' + i + ')' + original.slice(dot);
    name = original.slice(0, Math.max(0, 180 - suffix.length)).slice(0, dot).replace(/[\ud800-\udbff]$/, '') + suffix;
  }
  existing.add(compareName(name));
  return name;
}

async function checkRoom(client: Client, room: AvailableRoom) {
  const current = writable(await client.listRooms()).find(r => r.id === room.id);
  if (!current || current.name !== room.name || current.organisation !== room.organisation) {
    throw new ReviewError('The room or its permissions changed. Reconnect and review your destination.');
  }
}

export async function review(client: Client, room: AvailableRoom, choices: Choice[], read: Read, signal: AbortSignal) {
  const selected = choices.filter(f => f.selected);
  if (!selected.length) throw new ReviewError('Choose at least one file.');
  if (selected.length > 60) throw new ReviewError('Choose up to 60 files. CIFER limits how many files a connection can add in one hour.');
  await checkRoom(client, room);
  const names = new Set<string>();
  let offset = 0;
  for (;;) {
    signal.throwIfAborted();
    const page = await client.listFiles(room.id, { folderId: null, offset });
    if (page.room !== room.name) throw new ReviewError('The room changed. Reconnect to check the room.');
    for (const f of page.files) names.add(compareName(f.name ?? f.path));
    if (page.next_offset === undefined) break;
    if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset) throw new ReviewError('Could not verify existing filenames.');
    offset = page.next_offset;
  }
  const items: Review[] = [];
  for (const file of selected) {
    signal.throwIfAborted();
    const problem = fileProblem(file.path, file.size) ?? file.problem;
    if (problem) throw new ReviewError(file.path + ' · ' + problem);
    const bytes = await read(file.path);
    if (bytes.length !== file.size) throw new ReviewError(file.path + ' changed. Reopen the file picker.');
    items.push({ path: file.path, name: copyName(file.path, names), size: bytes.length, sha256: fingerprint(bytes) });
  }
  return items;
}

export type Outcome = { receipts: UploadReceipt[]; problem?: string; interrupted?: boolean; reconnect?: boolean };
export const expired = (error: unknown) => (error as { code?: string })?.code === 'RECONNECT';

export async function send(client: Client, room: AvailableRoom, items: Review[], read: Read,
  signal: AbortSignal, progress: (index: number) => void): Promise<Outcome> {
  const receipts: UploadReceipt[] = [];
  let pending = false;
  let name = '';
  try {
    await checkRoom(client, room);
    for (const [index, item] of items.entries()) {
      if (signal.aborted) return { receipts, interrupted: true };
      name = item.name;
      progress(index);
      const bytes = await read(item.path);
      if (bytes.length !== item.size || fingerprint(bytes) !== item.sha256) {
        throw new ReviewError('“' + item.path + '” changed after review. Select it again to review the new copy.');
      }
      if (signal.aborted) return { receipts, interrupted: true };
      pending = true;
      const receipt = await client.addFile(room.id, { name, bytes });
      if (!receipt.verified || receipt.sha256 !== item.sha256 || receipt.bytes !== item.size ||
        receipt.name !== name || receipt.room !== room.name) throw new Error();
      receipts.push(receipt);
      pending = false;
    }
    return { receipts };
  } catch (error) {
    const reconnect = expired(error);
    const problem = error instanceof ReviewError ? error.message : reconnect
      ? 'Access ended. Connect again before sending any remaining files.'
      : pending ? 'Could not verify “' + name + '”. Check the room before trying again to avoid duplicate copies.'
      : 'Could not check the room or read the selected file. Review your selection and permissions.';
    return { receipts, problem, reconnect };
  }
}
