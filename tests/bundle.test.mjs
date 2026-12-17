// Load the exact desktop bundle in a small stand-in for Obsidian. Only the
// temporary test folder is exposed. External calls during discovery fail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { runInThisContext } from 'node:vm';
const loadModule = createRequire(import.meta.url);
const { Window } = loadModule('happy-dom');
const bundle = readFileSync(new URL('../main.js', import.meta.url), 'utf8');
class TFile {
  constructor(path, text = 'ABC') { this.path = path; this.stat = { size: Buffer.byteLength(text) }; }
}
class TFolder {
  constructor(path, children) { this.path = path; this.children = children; }
  isRoot() { return this.path === '/'; }
}
function start(t, links = {}) {
  const win = new Window();
  const root = mkdtempSync(join(tmpdir(), 'cifer-bundle-'));
  t.after(() => { win.close(); rmSync(root, { recursive: true, force: true }); });
  const document = win.document;
  const el = win.HTMLElement.prototype;
  el.addClass = function (s) { this.classList.add(s); };
  el.empty = function () { this.replaceChildren(); };
  el.setText = function (s) { this.textContent = s; };
  el.appendText = function (s) { this.append(s); };
  el.createEl = function (tag, props = {}) {
    const node = document.createElement(tag);
    if (props.text) node.textContent = props.text;
    if (props.cls) node.className = props.cls;
    for (const key of ['type', 'value']) if (key in props) node.setAttribute(key, props[key]);
    for (const [k, v] of Object.entries(props.attr ?? {})) node.setAttribute(k, v);
    this.appendChild(node);
    return node;
  };
  el.createDiv = function (props) { return this.createEl('div', props); };
  el.createSpan = function (props) { return this.createEl('span', props); };
  const commands = [], events = [];
  class FileSystemAdapter { getBasePath() { return root; } }
  const obsidian = {
    TFile, TFolder, FileSystemAdapter, Notice: class {},
    addIcon() {}, setIcon() {}, parseLinktext: s => ({ path: s.split('#')[0] }),
    FuzzySuggestModal: class {}, MarkdownView: class {},
    Modal: class {
      constructor(app) {
        this.app = app;
        this.modalEl = document.body.createDiv();
        this.titleEl = this.modalEl.createDiv();
        this.contentEl = this.modalEl.createDiv();
      }
      open() { this.onOpen(); }
      close() { this.onClose(); this.modalEl.remove(); }
    },
    Plugin: class {
      app = {
        workspace: { on: (event, handler) => ({ event, handler }), getLeavesOfType: () => [] },
        vault: { adapter: new FileSystemAdapter(), getAllFolders: () => [new TFolder('CIFER', [])] },
        metadataCache: { getFileCache: () => ({ embeds: Object.keys(links).map(link => ({ link })) }),
          getFirstLinkpathDest: path => links[path] },
      };
      addStatusBarItem() { return document.body.createDiv(); }
      addRibbonIcon() {}
      registerEvent(e) { events.push(e.event); }
      addCommand(c) { commands.push(c.id); }
    },
  };
  const instance = { exports: {} };
  const load = runInThisContext('(function(require,module){' + bundle + '\n})');
  load(id => {
    if (id === 'obsidian') return obsidian;
    if (id === 'node:os') return { homedir: () => root };
    if (id === 'node:https') return { request() { throw Error('Unexpected network call'); } };
    assert.ok(id.startsWith('node:'));
    return loadModule(id);
  }, instance);
  const plugin = new instance.exports();
  plugin.onload();
  assert.deepEqual(commands, ['send-note', 'send-folder', 'connection', 'auto-sync']);
  assert.deepEqual(events, ['file-menu', 'files-menu', 'editor-menu']);
  const button = label => [...document.querySelectorAll('button')].find(b => b.textContent === label);
  const selection = () => [...document.querySelectorAll('input')].map(e => [e.getAttribute('aria-label'), e.checked]);
  return { plugin, root, button, selection, document };
}

test('bundled note picker deduplicates attachments, leaves them unchecked and ignores linked notes', t => {
  const image = new TFile('media/photo.png');
  const { plugin, selection, button } = start(t, { 'photo.png': image, 'photo.png#1': image, 'Journal': new TFile('Journal.md') });
  plugin.show([new TFile('Project.md')]);
  assert.deepEqual(selection(), [['Project.md', true], ['media/photo.png', false]]);
  assert.ok(button('Connect to CIFER'));
  assert.equal(button('Review files'), undefined);
  button('Cancel').click();
  assert.equal(plugin.modal, undefined);
});

test('desktop release metadata matches the build and the CLI stays out of the plugin', () => {
  const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('manifest.json'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.description, pkg.description);
  assert.equal(manifest.isDesktopOnly, true);
  assert.equal(JSON.parse(read('versions.json'))[manifest.version], manifest.minAppVersion);
  assert.match(read('styles.css'), /\.cf-share/);
  assert.ok(bundle.includes(read('LICENSE').trim()));
  assert.doesNotMatch(bundle, /child_process|node:readline|xdg-open|\/usr\/bin\/open/);
  assert.doesNotMatch(bundle, /\/Users\/|\/home\/|file:\.\.\/|sourceMappingURL/);
});

test('an empty folder explains how to get started without implying anything has uploaded', async t => {
  const { plugin, root, document, button } = start(t);
  mkdirSync(join(root, 'CIFER'));
  writeFileSync(join(root, 'Outside.md'), 'Outside');
  const room = { id: randomUUID(), name: 'Notes', organisation: 'Studio', can_add_files: true };
  const rooms = { rooms: [room], connected_by: 'test@example.test', connection_ends: 'later' };
  plugin.session = { rooms, vault: { client: { listRooms: async () => rooms } } };
  t.after(() => plugin.sync.stopAll(true));
  const wait = async condition => {
    const deadline = Date.now() + 2500;
    while (!condition() && Date.now() < deadline) await setImmediate();
    assert.ok(condition(), document.body.textContent);
  };
  plugin.showSync('CIFER');
  await wait(() => button('Review sync') && !plugin.modal.working);
  button('Review sync').click();
  await wait(() => button('Start sync') && !plugin.modal.working);
  assert.match(document.body.textContent, /0 eligible now/);
  assert.match(document.body.textContent, /save a note with some text inside “CIFER”/);
  assert.doesNotMatch(document.body.textContent, /Outside\.md/);
  assert.equal(plugin.sync.running.size, 0);
  button('Start sync').click();
  await wait(() => document.body.textContent.includes('Waiting for a note with text'));
  assert.equal(plugin.sync.running.size, 1);
  button('Done').click();
  assert.equal(plugin.sync.running.size, 1);
  await plugin.sync.pause('CIFER');
  assert.equal(plugin.sync.running.size, 0);
});

test('bundled folder picker stays inside the subtree, excludes hidden files and supports selection changes', t => {
  const { plugin, selection, button } = start(t, { 'elsewhere.pdf': new TFile('other/elsewhere.pdf') });
  plugin.show([new TFolder('A', [new TFile('A/draft.md'), new TFile('A/1.pdf'), new TFile('A/.hidden.md'),
    new TFolder('A/Sub', [new TFile('A/Sub/plan.md')])])]);
  assert.deepEqual(selection(), [['A/draft.md', true], ['A/Sub/plan.md', true], ['A/1.pdf', false]]);
  button('Clear').click();
  assert.ok(selection().every(([, checked]) => !checked));
  button('Notes only').click();
  assert.equal(selection().filter(([, checked]) => checked).length, 2);
  button('Cancel').click();
});

test('packaged review requires an explicit send and sends the selected attachment exactly once', async t => {
  const { plugin, root, button, document } = start(t, { 'plan.pdf': new TFile('plan.pdf') });
  for (const name of ['note.md', 'plan.pdf']) writeFileSync(join(root, name), 'ABC');
  const room = { name: 'Example', organisation: 'Acme', id: randomUUID(), can_add_files: true };
  const rooms = { rooms: [room], connected_by: 'test@example.test', connection_ends: 'today' };
  const sends = [];
  const client = {
    listRooms: async () => rooms,
    listFiles: async () => ({ room: room.name, files: [] }),
    addFile: async (id, { name, bytes }) => {
      assert.equal(id, room.id);
      sends.push(name);
      return { verified: true, room: room.name, name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
    },
  };
  plugin.session = { rooms, vault: { client } };
  plugin.show([new TFile('note.md')]);
  document.querySelectorAll('input')[1].click();
  async function clickAndWait(text) {
    button(text).click();
    const limit = Date.now() + 2000;
    while (plugin.modal?.working && Date.now() < limit) await setImmediate();
  }
  await clickAndWait('Review files');
  assert.deepEqual(sends, []);
  assert.match(document.body.textContent, /Review your upload/);
  await clickAndWait('Send 2 files');
  assert.deepEqual(sends, ['note.md', 'plan.pdf']);
  assert.match(document.body.textContent, /Upload verified/);
  button('Done').click();
});

test('desktop auto sync starts only after preview, writes eligible notes and pauses without touching originals', async t => {
  const { plugin, root, document, button } = start(t);
  mkdirSync(join(root, 'CIFER'));
  writeFileSync(join(root, 'CIFER', 'Shared.md'), 'selected text');
  writeFileSync(join(root, 'CIFER', 'Plan.pdf'), 'not selected');
  writeFileSync(join(root, 'Elsewhere.md'), 'private');
  const target = { id: randomUUID(), name: 'Work', organisation: 'Studio', can_add_files: true };
  const rooms = { rooms: [target], connected_by: 'person@example.test', connection_ends: 'later' };
  const uploaded = [];
  const client = {
    listRooms: async () => rooms,
    listFiles: async () => ({ room: target.name, files: [] }),
    addFile: async (id, { name, bytes }) => {
      assert.equal(id, target.id);
      uploaded.push(name);
      return { id: randomUUID(), verified: true, room: target.name, name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
    },
  };
  plugin.session = { rooms, vault: { client } };
  t.after(() => plugin.sync.stopAll(true));
  const wait = async condition => {
    const deadline = Date.now() + 2500;
    while (!condition() && Date.now() < deadline) await setImmediate();
    assert.ok(condition(), document.body.textContent);
  };
  const { utimesSync } = await import('node:fs');
  utimesSync(join(root, 'CIFER', 'Shared.md'), new Date(0), new Date(0));
  plugin.showSync('CIFER');
  await wait(() => button('Review sync') && !plugin.modal.working);
  assert.ok(button('Cancel'));
  assert.equal(button('Done'), undefined);
  assert.match(document.body.textContent, /Choose Review sync, then Start sync/);
  button('Review sync').click();
  await wait(() => button('Start sync') && !plugin.modal.working);
  assert.match(document.body.textContent, /Shared.md/);
  assert.doesNotMatch(document.body.textContent, /Elsewhere.md|Plan.pdf/);
  assert.deepEqual(uploaded, []);
  button('Start sync').click();
  await wait(() => button('Pause') && document.body.textContent.includes('1 added'));
  assert.match(document.body.textContent, /Desktop sync is on/);
  assert.equal(button('Review sync'), undefined);
  assert.ok(button('Done'));
  assert.deepEqual(uploaded, ['Shared.md']);
  button('Pause').click();
  await wait(() => button('Resume') && !plugin.modal.working);
  assert.equal(plugin.sync.running.size, 0);
  button('Remove').click();
  await wait(() => !plugin.modal.working);
  assert.equal(plugin.sync.rules.length, 0);
  assert.equal(readFileSync(join(root, 'CIFER', 'Shared.md'), 'utf8'), 'selected text');
  button('Cancel').click();
});
