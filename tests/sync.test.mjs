import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, link, symlink, mkdir, rename, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { storeFor, withLock, readJSON, saveJSON } from '../src/sync-storage.ts';
import { makeRule, syncOnce } from '../src/sync.ts';
import { validFolder, scan, selectSource } from '../src/scan.ts';
import { watch } from '../src/watch.ts';
import { fingerprint } from '../src/transfer.ts';
import { cli } from '../src/cli.ts';

const signal = new AbortController().signal;
async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'cifer-auto-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const base = join(home, 'vault');
  const folder = join(base, 'CIFER');
  await mkdir(folder, { recursive: true });
  const store = await storeFor(base, home);
  const source = await selectSource(store.root, 'CIFER', !!options.attachments);
  const room = { id: randomUUID(), name: 'Project', organisation: 'Studio', can_add_files: true, can_manage_files: true };
  const rule = makeRule(source, room, !!options.update);
  const files = new Map(), writes = [];
  const client = {
    listRooms: async () => ({ rooms: [room] }),
    listFiles: async () => ({ room: room.name, files: Array.from(files, ([id, f]) => ({ id, name: f.name })) }),
    addFile: async (target, { name, bytes }) => {
      assert.equal(target, room.id);
      const id = randomUUID();
      files.set(id, { name, bytes });
      writes.push(name);
      return { id, name, verified: true, room: room.name, bytes: bytes.length, sha256: fingerprint(bytes) };
    },
    downloadFile: async (_, id) => ({ name: files.get(id).name, data: files.get(id).bytes }),
    editFile: async (target, old, before, after) => {
      const { name, bytes } = files.get(old);
      assert.equal(new TextDecoder().decode(bytes), before);
      files.delete(old);
      const receipt = await client.addFile(target, { name, bytes: Buffer.from(after) });
      const { verified, ...rest } = receipt;
      return { ...rest, previous_id_in_trash: old };
    },
  };
  const put = (name, text) => writeFile(join(folder, name), text);
  const pass = (opts = {}) => syncOnce(store, client, rule, { signal, ...opts });
  return { home, base, folder, room, rule, files, client, store, put, pass, writes };
}

test('only eligible files inside the selected tree are considered, including in a packaged offline preview', async t => {
  const f = await fixture(t);
  await mkdir(join(f.folder, 'sub'));
  await mkdir(join(f.folder, '.private'));
  await f.put('sub/Share.md', 'Share');
  await f.put('sub/1.pdf', 'PDF');
  await f.put('.private/Never.md', 'private');
  await f.put('Secret.key', 'secret');
  await f.put('empty.md', '');
  const outside = join(f.base, 'Elsewhere.md');
  await writeFile(outside, 'Outside');
  await symlink(outside, join(f.folder, 'linked.md'));
  await link(outside, join(f.folder, 'linked2.md'));
  await symlink(f.base, join(f.folder, 'escape'));
  for (const path of ['', '.', '..', '../foo', 'x/y/..', 'x\\y', '/top', '.obsidian', 'sub/.git', 'tokens']) {
    assert.equal(validFolder(path), false, path);
  }
  await assert.rejects(selectSource(f.store.root, 'CIFER/escape', false));
  const preview = execFileSync('dist/cifer-obsidian.cjs', ['preview', '--vault', f.base], { encoding: 'utf8' });
  assert.match(preview, /CIFER\/sub\/Share.md/);
  assert.doesNotMatch(preview, /linked|Never|1\.pdf|Elsewhere/);
  assert.deepEqual((await scan(f.store.root, { ...f.rule.source, attachments: true })).files.map(s => s.path), ['CIFER/sub/1.pdf', 'CIFER/sub/Share.md']);
  await f.pass();
  assert.deepEqual(f.writes, ['Share.md']);
});

test('restarts use receipts, hash identical content and create distinct copies without Manage files', async t => {
  const f = await fixture(t);
  await f.put('Note.md', 'one');
  await f.pass();
  const file = f.store.journal(f.room.id);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(f.home, '.cifer-obsidian'))).mode & 0o777, 0o700);
  await f.put('Note.md', 'one');
  assert.equal((await f.pass()).unchanged, 1);
  await f.put('Note.md', 'two');
  const lines = [];
  const run = () => cli(['sync', '--vault', f.base, '--room', 'Project'], { signal, home: f.home, vault: { client: f.client }, out: line => lines.push(line) });
  assert.equal(await run(), 0);
  assert.equal(await run(), 0);
  assert.deepEqual(f.writes, ['Note.md', 'Note (2).md']);
  await rm(join(f.folder, 'Note.md'));
  await f.pass();
  assert.equal(f.files.size, 2);
  assert.doesNotMatch(await readFile(file, 'utf8'), /"one"|"two"|accessToken|refreshToken/);
});

test('watch catches newly saved notes and revisions while running, and stops on cancellation', async t => {
  const f = await fixture(t, { update: true });
  const stop = new AbortController();
  const stats = [];
  const job = watch(f.store, f.client, f.rule, { interval: 15, settleMs: 20, signal: stop.signal, report: e => stats.push(e.stats) });
  t.after(async () => { stop.abort(); await job; });
  const until = async fn => {
    const deadline = Date.now() + 2500;
    while (!fn() && Date.now() < deadline) await delay(10);
    assert.ok(fn());
  };
  await until(() => stats.length);
  await f.put('draft.md', 'first');
  await until(() => stats.some(s => s.added === 1));
  await f.put('draft.md', 'revised');
  await until(() => stats.some(s => s.updated === 1));
  stop.abort();
  await job;
  await f.put('another.md', 'after pause');
  await delay(40);
  assert.equal(f.files.size, 1);
  assert.equal(new TextDecoder().decode([...f.files.values()][0].bytes), 'revised');
});

test('in-place mode detects remote edits, moves and lost access without touching them', async t => {
  const f = await fixture(t, { update: true });
  await f.put('notes.md', 'original');
  await f.pass();
  const original = [...f.files.values()][0];
  original.bytes = Buffer.from('their edit');
  await f.put('notes.md', 'local edit');
  assert.deepEqual((await f.pass()).conflicts, ['CIFER/notes.md']);
  original.name = 'renamed.md';
  assert.equal((await f.pass()).conflicts.length, 1);
  f.room.can_manage_files = false;
  await assert.rejects(f.pass(), /permissions/);
  f.client.listRooms = async () => { throw Object.assign(new Error(), { code: 'RECONNECT' }); };
  await assert.rejects(watch(f.store, f.client, f.rule, { signal, report() {} }), { code: 'RECONNECT' });
  assert.deepEqual(f.writes, ['notes.md']);
});

test('automatic sync leaves binary revisions and long Markdown as separate numbered files', async t => {
  const f = await fixture(t, { update: true, attachments: true });
  await f.put('image.png', 'original');
  await f.put('long.md', 'x'.repeat(100001));
  await f.pass();
  await f.put('image.png', 'revision');
  await f.put('long.md', 'next');
  assert.equal((await f.pass()).added, 2);
  assert.deepEqual(f.writes, ['image.png', 'long.md', 'image (2).png', 'long (2).md']);
});

test('recovers an acknowledged server write after a lost response without uploading twice', async t => {
  const f = await fixture(t);
  await f.put('x.md', 'text');
  const add = f.client.addFile;
  f.client.addFile = async (...args) => { await add(...args); throw Error('lost reply'); };
  await assert.rejects(f.pass(), /not confirmed/);
  assert.equal((await f.pass()).unchanged, 1);
  assert.equal(f.writes.length, 1);
});

test('no automatic replay on an uncertain failure, explicit retry requires a missing destination', async t => {
  const f = await fixture(t);
  await f.put('x.md', 'draft');
  let attempts = 0;
  const add = f.client.addFile;
  f.client.addFile = async () => { attempts++; throw Error('network failure'); };
  await assert.rejects(f.pass(), /not confirmed/);
  await assert.rejects(f.pass(), /not confirmed/);
  assert.equal(attempts, 1);
  f.client.addFile = add;
  await f.pass({ retry: true });
  assert.equal(f.writes.length, 1);
});

test('stops if the chosen directory is replaced or the room is already locked', async t => {
  const f = await fixture(t);
  await withLock(f.store.journal(f.room.id), () => assert.rejects(f.pass(), /Another CIFER sync/));
  await rename(f.folder, f.folder + '-old');
  await mkdir(f.folder);
  await f.put('new.md', 'replacement');
  await assert.rejects(f.pass(), /replaced/);
  assert.deepEqual(f.writes, []);
});

test('no credentials or online calls for a local preview, and explicit destination required to sync', async t => {
  const f = await fixture(t);
  const runtime = { signal, out() {}, home: f.home };
  assert.equal(await cli(['preview', '--vault', f.base], runtime), 0);
  await assert.rejects(cli(['watch', '--vault', f.base], runtime), /require --room/);
  await assert.rejects(cli(['sync', '--vault', f.base, '--room', f.room.id, '--delete'], runtime), /Invalid command/);
});

test('waits out the hourly write limit and blocks private key material', async t => {
  const f = await fixture(t);
  await f.put('never.md', '-----BEGIN PRIVATE KEY-----\nprivate');
  await f.put('ok.md', 'ok');
  const file = f.store.journal(f.room.id);
  await saveJSON(file, { version: 1, writes: Array(60).fill(Date.now()), entries: {} });
  assert.equal((await f.pass()).queued, 1);
  const journal = await readJSON(file);
  journal.writes = [];
  await saveJSON(file, journal);
  assert.equal((await f.pass()).skipped, 1);
  assert.deepEqual(f.writes, ['ok.md']);
});

test('guided headless startup lists the scope and requires confirmation before the first transfer', async t => {
  const f = await fixture(t);
  await f.put('note.md', 'hello');
  const responses = ['y', '1', 'n', 'n'];
  const messages = [];
  const runtime = { home: f.home, signal, out: s => messages.push(s), ask: async () => responses.shift(),
    vault: { client: f.client, connect: async () => ({ rooms: { rooms: [f.room] } }) } };
  assert.equal(await cli(['start', '--vault', f.base], runtime), 0);
  assert.equal(responses.length, 0);
  assert.equal(f.writes.length, 0);
  assert.match(messages.join('\n'), /CIFER\/note\.md/);
  assert.match(messages.join('\n'), /Destination · Project/);
});

test('headless device authorization waits for approval and prints no private device material', async () => {
  const log = [];
  const vault = {
    connect: async opts => {
      assert.equal(opts.mode, 'device');
      return { url: 'https://app.vault.cifer.network/oauth/device', userCode: 'SAMPLE', secret: 'never-disclose' };
    },
    wait: async () => ({ rooms: [{ id: randomUUID(), can_add_files: true, name: 'Room', organisation: 'Studio' }],
      connection_ends: 'tomorrow', token: 'never-disclose' }),
  };
  await cli(['connect'], { signal, vault, out: line => log.push(line) });
  assert.match(log.join('\n'), /SAMPLE/);
  assert.match(log.join('\n'), /Room · Studio/);
  assert.doesNotMatch(log.join('\n'), /never-disclose/);
});

test('an edit during remote verification defers the new content for the next pass', async t => {
  const f = await fixture(t, { update: true });
  await f.put('a.md', 'before');
  await f.pass();
  await f.put('a.md', 'edited');
  const get = f.client.downloadFile;
  f.client.downloadFile = async (...args) => { await f.put('a.md', 'changed again'); return get(...args); };
  assert.equal((await f.pass()).queued, 1);
  assert.equal(f.writes.length, 1);
  f.client.downloadFile = get;
  assert.equal((await f.pass()).updated, 1);
  assert.equal(new TextDecoder().decode([...f.files.values()][0].bytes), 'changed again');
});
