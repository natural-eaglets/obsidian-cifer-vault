import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVault } from '@cifer-security/vault';
import { localReader } from '../src/local.ts';
import { approve, transport, ORIGIN } from '../src/connection.ts';
import { fileProblem, review, send, writable, LIMIT } from '../src/transfer.ts';

const room = { id: randomUUID(), name: 'Studio', organisation: 'Example', can_add_files: true };
const item = (path, selected = true) => ({ path, selected, size: 3 });
const read = async () => Buffer.from('ABC');
const signal = new AbortController().signal;
function fixture() {
  const uploads = [];
  const client = {
    listRooms: async () => ({ rooms: [room] }),
    listFiles: async (id, { folderId }) => {
      assert.equal(id, room.id);
      assert.equal(folderId, null);
      return { room: room.name, files: [] };
    },
    addFile: async (id, { name, bytes }) => {
      assert.equal(id, room.id);
      uploads.push(name);
      return { verified: true, id: randomUUID(), room: room.name, name, bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') };
    },
  };
  return { client, uploads };
}

test('never offers unavailable, archived or read-only rooms', () => {
  assert.deepEqual(writable({ rooms: [room, { ...room, available: false }, { ...room, archived: true },
    { ...room, can_add_files: false }, { ...room, id: 'not-an-id' }] }), [room]);
});

test('checks every page, previews copies, ignores unchecked items and sends only on confirmation', async () => {
  const { client, uploads } = fixture();
  client.listFiles = async (_, { offset }) => ({ room: room.name,
    files: [{ name: offset ? 'demo (2).md' : 'DEMO.md' }], next_offset: offset ? undefined : 1 });
  const entries = [item('Notes/Demo.md'), item('Team/Demo.md'), item('Private.pdf', false), item('My  draft.md')];
  const items = await review(client, room, entries, read, signal);
  assert.deepEqual(uploads, []);
  assert.deepEqual(items.map(i => i.name), ['Demo (3).md', 'Demo (4).md', 'My draft.md']);
  const result = await send(client, room, items, read, signal, () => {});
  assert.equal(result.receipts.length, 3);
  assert.deepEqual(uploads, items.map(i => i.name));
});

test('rejects changes after review even when size is identical', async () => {
  const { client, uploads } = fixture();
  const items = await review(client, room, [item('brief.md')], read, signal);
  const result = await send(client, room, items, async () => Buffer.from('XYZ'), signal, () => {});
  assert.match(result.problem, /changed/);
  assert.deepEqual(uploads, []);
});

test('rechecks destination, permission and expiration before the first write', async () => {
  const { client, uploads } = fixture();
  const items = await review(client, room, [item('plan.md')], read, signal);
  for (const change of [{ name: 'Different' }, { id: randomUUID() }, { can_add_files: false }]) {
    client.listRooms = async () => ({ rooms: [{ ...room, ...change }] });
    const result = await send(client, room, items, read, signal, () => {});
    assert.match(result.problem, /permissions/);
  }
  client.listRooms = async () => { throw Object.assign(new Error(), { code: 'RECONNECT' }); };
  assert.ok((await send(client, room, items, read, signal, () => {})).reconnect);
  assert.deepEqual(uploads, []);
});

test('stops after an unverified receipt without retrying or exposing server diagnostics', async () => {
  for (const response of [null, { verified: false }, { verified: true, sha256: 'wrong' }]) {
    const { client, uploads } = fixture();
    const items = await review(client, room, [item('a.md'), item('b.md'), item('c.md')], read, signal);
    const add = client.addFile;
    client.addFile = async (...args) => {
      const receipt = await add(...args);
      if (uploads.length === 1) return receipt;
      if (!response) throw Error('PRIVATE CONTENT');
      return { ...receipt, ...response };
    };
    const result = await send(client, room, items, read, signal, () => {});
    assert.equal(result.receipts.length, 1);
    assert.doesNotMatch(result.problem, /PRIVATE CONTENT/);
    assert.match(result.problem, /verify/);
    assert.deepEqual(uploads, ['a.md', 'b.md']);
  }
});

test('cancellation during an in-flight file preserves the receipt and skips remaining files', async () => {
  const { client, uploads } = fixture();
  const items = await review(client, room, [item('a.md'), item('b.md')], read, signal);
  const stop = new AbortController();
  const add = client.addFile;
  client.addFile = (...args) => { stop.abort(); return add(...args); };
  const result = await send(client, room, items, read, stop.signal, () => {});
  assert.equal(result.interrupted, true);
  assert.equal(result.receipts.length, 1);
  assert.deepEqual(uploads, ['a.md']);
});

test('screen unsupported names, traversal and invalid sizes before reading', async () => {
  for (const path of ['.obsidian/token.md', '../a.md', '/absolute.md', 'A//b.md', 'a\\b.md', 'app.js', 'api_keys.txt', 'passwords.md']) {
    assert.ok(fileProblem(path, 4), path);
  }
  assert.ok(fileProblem('test.md', 0));
  assert.ok(fileProblem('test.md', LIMIT + 1));
  assert.equal(fileProblem('test.md', LIMIT), undefined);
  const { client } = fixture();
  await assert.rejects(review(client, room, [], read, signal));
  await assert.rejects(review(client, room, Array.from({ length: 61 }, (_, n) => item(n + '.md')), read, signal));
});

test('local reads reject links, hidden paths, recognizable keys and out-of-vault targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cifer-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'vault');
  await mkdir(root);
  await writeFile(join(dir, 'outside.md'), 'do not send');
  await writeFile(join(root, 'note.md'), 'Résumé');
  await writeFile(join(root, 'bad.md'), '-----BEGIN PRIVATE KEY-----');
  await writeFile(join(root, '.hidden.md'), 'secret');
  await symlink(join(dir, 'outside.md'), join(root, 'alias.md'));
  await symlink(dir, join(root, 'links'));
  await link(join(dir, 'outside.md'), join(root, 'linked.md'));
  const local = localReader(root);
  assert.equal(new TextDecoder().decode(await local('note.md')), 'Résumé');
  for (const path of ['alias.md', 'links/outside.md', 'linked.md', '../outside.md', 'bad.md', '.hidden.md']) {
    await assert.rejects(local(path), /Cannot send/);
  }
});

test('transport refuses unexpected endpoints before a network request', async () => {
  for (const url of ['https://example.invalid/mcp', ORIGIN + '.invalid/mcp', ORIGIN + '/mcp?key=private', ORIGIN + '/oauth/device', ORIGIN + '/other']) {
    await assert.rejects(transport(url, { method: 'POST' }), /Unexpected/);
  }
});

test('cancelling browser approval shuts down the temporary loopback listener', async () => {
  const abort = new AbortController();
  const session = createVault({ fetchImpl: async () => Response.json({ client_id: 'example' }) });
  let back;
  await assert.rejects(approve(session, abort.signal, async url => {
    back = new URL(url).searchParams.get('redirect_uri');
    abort.abort();
  }));
  assert.match(back, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  await assert.rejects(fetch(back));
});
