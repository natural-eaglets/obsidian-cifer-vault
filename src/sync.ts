import type { AvailableRoom, RoomList, VaultClient } from '@cifer-security/vault';
import { localReader } from './local.ts';
import { confirmSource, scan, unchanged, validFolder, type Source } from './scan.ts';
import { hash, readJSON, saveJSON, withLock, type Store } from './sync-storage.ts';
import { compareName, copyName, expired, fingerprint, isId, isNote, ReviewError, writable } from './transfer.ts';

export type Rule = { source: Source; room: Pick<AvailableRoom, 'id' | 'name' | 'organisation'>; update: boolean };
type Client = Pick<VaultClient, 'listRooms' | 'listFiles' | 'downloadFile' | 'editFile' | 'addFile'>;
type RecordItem = { id: string; name: string; sha: string; stamp: string };
type Pending = Omit<RecordItem, 'id' | 'stamp'> & { key: string };
type Journal = { version: 1; entries: Record<string, RecordItem>; pending?: Pending; writes: number[] };
export type Counts = { added: number; updated: number; skipped: number; unchanged: number; queued: number; rateLimited?: boolean; conflicts: string[] };
export type PassOptions = { signal: AbortSignal; settleMs?: number; retry?: boolean; checkAccess?: boolean };
const hour = 3600_000;

export function makeRule(source: Source, dest: AvailableRoom, update: boolean): Rule {
  const { id, name, organisation } = dest;
  const rule = { source, room: { id, name, organisation }, update };
  if (!validRule(rule) || dest.archived || !dest.can_add_files || (update && !dest.can_manage_files)) {
    throw new ReviewError('Select a room approved for this sync mode.');
  }
  return rule;
}
function validRule(x: Rule) {
  return validFolder(x?.source?.folder) && typeof x.source.identity === 'string' && typeof x.source.attachments === 'boolean' &&
    typeof x.update === 'boolean' && isId(x.room?.id) && typeof x.room.name === 'string' && typeof x.room.organisation === 'string';
}
export async function loadRules(store: Store): Promise<Rule[]> {
  const rules = await readJSON<Rule[]>(store.rules, []);
  if (!Array.isArray(rules) || !rules.every(validRule)) throw new ReviewError('Invalid folder settings. Check ~/.cifer-obsidian.');
  return rules;
}
export function authorized(list: RoomList, rule: Rule) {
  return writable(list).some(r => r.id === rule.room.id && r.name === rule.room.name && r.organisation === rule.room.organisation &&
    (!rule.update || r.can_manage_files === true));
}

async function destination(client: Client, rule: Rule, signal: AbortSignal) {
  const files = new Map<string, string>();
  for (let offset = 0;;) {
    signal.throwIfAborted();
    const page = await client.listFiles(rule.room.id, { folderId: null, offset });
    if (page.room !== rule.room.name) throw new ReviewError('The destination room changed. Check the room before resuming.');
    for (const file of page.files) files.set(file.id, file.name ?? file.path);
    if (page.next_offset === undefined) break;
    if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset) throw new ReviewError('Could not verify room contents.');
    offset = page.next_offset;
  }
  return files;
}

function editable(bytes: Uint8Array) {
  if (bytes.length > 400_000) return;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text && text.length <= 100_000 && !text.includes('\0')) return text;
  } catch { /* Other encodings are saved as separate copies. */ }
}

function unconfirmed(name: string) {
  return new ReviewError('Check “' + name + '” in CIFER before retrying. The last change was not confirmed.');
}

// The journal records intent before each write and the verified ID afterward.
// If an answer was lost, reconcile against the actual bytes, never repeat a
// write on a timer. A new attempt needs an explicit retry after inspection.
async function reconcile(client: Client, rule: Rule, journal: Journal, remote: Map<string, string>, options: PassOptions) {
  const pending = journal.pending!;
  const before = journal.entries[pending.key];
  const matches = [...remote].filter(([id, name]) => name === pending.name && id !== before?.id);
  if (matches.length === 1) {
    const id = matches[0][0];
    const original = await client.downloadFile(rule.room.id, id);
    if (original.name === pending.name && fingerprint(original.data) === pending.sha) {
      journal.entries[pending.key] = { id, name: pending.name, sha: pending.sha, stamp: '' };
      delete journal.pending;
      return;
    }
  }
  if (options.retry && !matches.length && (!before || remote.get(before.id) === before.name)) {
    delete journal.pending;
    return;
  }
  throw unconfirmed(pending.name);
}

export async function syncOnce(store: Store, client: Client, rule: Rule, options: PassOptions): Promise<Counts> {
  if (!validRule(rule)) throw new ReviewError('Invalid folder or room.');
  const { signal } = options;
  const { room, source } = rule;
  const journalFile = store.journal(room.id);
  return withLock(journalFile, async () => {
    const journal = await readJSON<Journal>(journalFile, { version: 1, entries: {}, writes: [] });
    if (journal?.version !== 1 || !journal.entries || !Array.isArray(journal.writes)) throw new ReviewError('Invalid sync receipts.');
    const { files, skipped } = await scan(store.root, source, signal);
    const result: Counts = { added: 0, updated: 0, skipped, unchanged: 0, queued: 0, conflicts: [] };
    const todo = files.filter(file => {
      if (journal.entries[hash(file.path)]?.stamp === file.stamp) { result.unchanged++; return false; }
      if (options.settleMs && file.mtime <= Date.now() && file.mtime > Date.now() - options.settleMs) { result.queued++; return false; }
      return true;
    });
    if (!todo.length && !options.checkAccess && !journal.pending) return result;
    signal.throwIfAborted();
    if (!authorized(await client.listRooms(), rule)) throw new ReviewError('The room or its permissions changed. Reconnect and check the destination.');
    if (!todo.length && !journal.pending) return result;
    const remote = await destination(client, rule, signal);
    const names = new Set([...remote.values()].map(compareName));
    if (journal.pending) {
      await reconcile(client, rule, journal, remote, options);
      await saveJSON(journalFile, journal);
    }
    const read = localReader(store.root);
    journal.writes = journal.writes.filter(time => time > Date.now() - hour);
    for (const file of todo) {
      signal.throwIfAborted();
      const key = hash(file.path);
      const previous = journal.entries[key];
      await confirmSource(store.root, source);
      let bytes: Uint8Array;
      try { bytes = await read(file.path); }
      catch { result.skipped++; continue; }
      const sha = fingerprint(bytes);
      if (previous?.sha === sha) {
        previous.stamp = file.stamp;
        result.unchanged++;
        continue;
      }
      if (journal.writes.length >= 60) { result.queued++; result.rateLimited = true; continue; }
      if (previous && remote.get(previous.id) !== previous.name) {
        result.conflicts.push(file.path);
        continue;
      }
      let patch: { id: string; before: string; after: string } | undefined;
      const after = previous && rule.update && isNote(file.path) ? editable(bytes) : undefined;
      if (previous && after) {
        const original = await client.downloadFile(room.id, previous.id);
        if (original.name !== previous.name || fingerprint(original.data) !== previous.sha) {
          result.conflicts.push(file.path);
          continue;
        }
        const before = editable(original.data);
        if (before) patch = { id: previous.id, before, after };
      }
      const name = patch ? previous.name : copyName(file.path, names);
      await confirmSource(store.root, source);
      signal.throwIfAborted();
      if (!await unchanged(store.root, file)) { result.queued++; continue; }
      journal.pending = { key, name, sha };
      await saveJSON(journalFile, journal);
      let id: string;
      try {
        if (signal.aborted) { delete journal.pending; await saveJSON(journalFile, journal); signal.throwIfAborted(); }
        const receipt = patch
          ? await client.editFile(room.id, patch.id, patch.before, patch.after)
          : await client.addFile(room.id, { name, bytes });
        if (!isId(receipt.id) || receipt.name !== name || receipt.sha256 !== sha || receipt.bytes !== bytes.length ||
          ('verified' in receipt ? !receipt.verified || receipt.room !== room.name : receipt.previous_id_in_trash !== patch?.id)) throw new Error();
        id = receipt.id;
      } catch (err) {
        if (expired(err) || signal.aborted) throw err;
        throw unconfirmed(name);
      }
      journal.entries[key] = { id, sha, name, stamp: file.stamp };
      delete journal.pending;
      journal.writes.push(Date.now());
      await saveJSON(journalFile, journal);
      if (patch) result.updated++;
      else result.added++;
    }
    await saveJSON(journalFile, journal);
    return result;
  });
}

export function summary(stats: Counts) {
  return [stats.added + ' added', stats.updated + ' updated', stats.unchanged + ' unchanged',
    ...(stats.skipped ? [stats.skipped + ' skipped'] : []), ...(stats.queued ? [stats.queued + (stats.rateLimited ? ' queued for the hourly limit' : ' queued')] : []),
    ...(stats.conflicts.length ? ['Conflict in CIFER · ' + stats.conflicts.slice(0, 3).join(', ')] : [])].join(' · ');
}
