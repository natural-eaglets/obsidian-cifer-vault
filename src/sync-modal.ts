import { Modal, Notice } from 'obsidian';
import type CiferPlugin from './main.ts';
import { approve, newSession } from './connection.ts';
import { button, fileRow, hint, icon } from './modal.ts';
import { confirmSource, scan, selectSource, validFolder } from './scan.ts';
import { readJSON } from './sync-storage.ts';
import { makeRule, type Rule } from './sync.ts';
import { expired, ReviewError, writable } from './transfer.ts';
import { explain } from './watch.ts';

function check(parent: HTMLElement, text: string, initial: boolean, changed: (value: boolean) => void) {
  const row = parent.createEl('label', { cls: 'cf-check' });
  const input = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': text } });
  input.checked = initial;
  input.onchange = () => changed(input.checked);
  row.createSpan({ text });
  return input;
}

export class SyncModal extends Modal {
  private plugin: CiferPlugin;
  private release: () => void;
  private folder: string;
  private room = '';
  private attachments = false;
  private update = false;
  private stop = new AbortController();
  private working = false;
  private get closed() { return this.stop.signal.aborted; }
  private get body() { return this.contentEl; }
  private get sync() { return this.plugin.sync; }

  constructor(plugin: CiferPlugin, folder: string | undefined, release: () => void) {
    super(plugin.app);
    this.plugin = plugin;
    this.folder = folder ?? '';
    this.release = release;
  }

  onOpen() {
    this.modalEl.addClass('cf-share', 'cf-sync');
    this.run('Opening folder sync…', async () => {
      await this.sync.init();
      this.home();
    });
  }

  onClose() {
    this.sync.onChange = undefined;
    this.stop.abort();
    this.body.empty();
    this.release();
  }

  private title(text: string) {
    this.sync.onChange = undefined;
    this.titleEl.empty();
    icon(this.titleEl, 'cifer-vault-ring');
    this.titleEl.createSpan({ text });
    this.body.empty();
  }

  private run(label: string, task: () => Promise<void>) {
    if (this.closed || this.working) return;
    this.working = true;
    this.title(label);
    void task().catch(error => {
      if (this.closed) return;
      if (expired(error)) void this.plugin.disconnect();
      this.home(explain(error));
    }).finally(() => { this.working = false; });
  }

  private entry(rule: Rule, parent: HTMLElement) {
    const path = rule.source.folder;
    const row = parent.createDiv({ cls: 'cf-card' });
    const line = row.createDiv({ cls: 'cf-line' });
    const active = this.sync.running.has(path);
    const title = line.createDiv({ cls: 'cf-label' });
    icon(title, active ? 'refresh-cw' : 'pause-circle');
    title.createSpan({ text: path + ' → ' + rule.room.name });
    const status = hint(row, this.sync.status.get(path) ?? 'Paused · Review to resume');
    if (active) {
      hint(row, 'Desktop sync is on while Obsidian is open. Pause here before running the headless companion for this folder.');
      button(line, 'Pause', () => this.run('Pausing…', async () => {
        await this.sync.pause(path);
        this.home();
      }), 'cf-text');
    } else {
      const actions = line.createDiv({ cls: 'cf-actions' });
      button(actions, 'Resume', () => {
        this.folder = path;
        this.room = rule.room.id;
        this.attachments = rule.source.attachments;
        this.update = rule.update;
        if (this.plugin.session) this.review();
        else this.login();
      }, 'cf-text');
      button(actions, 'Remove', () => this.run('Removing sync…', async () => {
        await this.sync.remove(path);
        this.home();
      }), 'cf-text');
    }
    return () => {
      if (active !== this.sync.running.has(path)) return this.home();
      status.setText(this.sync.status.get(path) ?? 'Paused');
    };
  }

  private home(error?: string) {
    if (this.closed) return;
    this.title('Automatic folder sync');
    const session = this.plugin.session;
    if (error) this.body.createDiv({ cls: 'cf-warning', text: error });
    if (this.sync.rules.length) {
      const entries = this.sync.rules.map(r => this.entry(r, this.body));
      this.sync.onChange = () => entries.forEach(refresh => refresh());
    }
    const folders = this.app.vault.getAllFolders().filter(f => !f.isRoot() && validFolder(f.path) && !this.sync.running.has(f.path))
      .map(f => f.path).sort((a,b) => a.localeCompare(b));
    if (this.sync.running.size && !folders.length) {
      button(this.body.createDiv({ cls: 'cf-footer' }), 'Done', () => this.close(), 'mod-cta');
      return;
    }
    if (!this.folder && !this.sync.rules.length && folders.length === 1) this.folder = folders[0];
    const panel = this.body.createDiv({ cls: 'cf-card' });
    const label = panel.createDiv({ cls: 'cf-label' });
    icon(label, 'folder-sync');
    label.createSpan({ text: this.sync.rules.length ? 'Set up another folder' : 'Obsidian folder' });
    const pick = panel.createEl('select', { cls: 'dropdown cf-rooms', attr: { 'aria-label': 'Obsidian folder' } });
    pick.createEl('option', { value: '', text: folders.length ? 'Choose a folder' : 'Create a folder in Obsidian first' });
    for (const path of folders) pick.createEl('option', { value: path, text: path });
    pick.value = folders.includes(this.folder) ? this.folder : '';
    pick.onchange = () => {
      this.folder = pick.value;
      this.attachments = false;
      this.update = false;
      this.home();
    };
    check(panel, 'Include supported attachments in this folder', this.attachments, value => { this.attachments = value; });
    hint(panel, 'Sync current and future Markdown files, including all subfolders and note properties. Deleting a local file leaves its CIFER copy intact.');

    const dest = this.body.createDiv({ cls: 'cf-card' });
    const line = dest.createDiv({ cls: 'cf-line' });
    const destLabel = line.createDiv({ cls: 'cf-label' });
    icon(destLabel, 'lock-keyhole');
    destLabel.createSpan({ text: 'CIFER room' });
    const footer = this.body.createDiv({ cls: 'cf-footer' });
    button(footer, this.sync.rules.length ? 'Done' : 'Cancel', () => this.close());
    if (!session) {
      hint(dest, 'Approve “Allow adding new files” in your browser. For in-place note updates, also approve “Manage files”.');
      hint(dest, 'Only approve the “An unverified local app” request you start here.');
      button(footer, 'Connect to CIFER', () => this.login(), 'mod-cta');
      return;
    }
    button(line, 'Disconnect', () => this.run('Disconnecting…', async () => {
      await this.plugin.disconnect();
      this.room = '';
      this.home();
    }), 'cf-text');
    hint(dest, session.rooms.connected_by + ' · Until ' + session.rooms.connection_ends);
    const rooms = writable(session.rooms);
    if (!rooms.length) {
      hint(dest, 'No writable room. Disconnect and approve “Allow adding new files”.');
      return;
    }
    if (!this.room && rooms.length === 1) this.room = rooms[0].id;
    const choice = dest.createEl('select', { cls: 'dropdown cf-rooms', attr: { 'aria-label': 'CIFER room' } });
    choice.createEl('option', { value: '', text: 'Choose a room' });
    for (const r of rooms) choice.createEl('option', { value: r.id, text: r.name + ' · ' + r.organisation + ' · ' + r.id.slice(0, 8) });
    const room = rooms.find(r => r.id === this.room);
    choice.value = room?.id ?? '';
    choice.onchange = () => { this.room = choice.value; this.update = false; this.home(); };
    if (room?.can_manage_files) {
      check(dest, 'Update synced Markdown notes in place', this.update, enabled => { this.update = enabled; });
    } else {
      this.update = false;
      hint(dest, 'Edits make numbered copies. To update notes in place, reconnect with Manage files.');
    }
    if (!this.sync.rules.length) hint(dest, 'Connected. Choose Review sync, then Start sync to turn on automatic uploads.');
    const review = button(footer, 'Review sync', () => this.review(), 'mod-cta');
    review.disabled = !pick.value || !room;
  }

  private login() {
    this.run('Approve in your browser', async () => {
      hint(this.body, 'Select a room and allow adding files. Choose Manage files for in-place note updates. Return here after approval.');
      hint(this.body, 'Sync starts only after you review the folder and choose Start sync.');
      button(this.body.createDiv({ cls: 'cf-footer' }), 'Cancel', () => this.close());
      const vault = newSession();
      try {
        const rooms = await approve(vault, this.stop.signal);
        if (!this.closed) {
          this.plugin.session = { rooms, vault };
          this.home();
          return;
        }
      } catch {
        if (!this.closed) this.home('Connection did not finish. Check your browser or connect again.');
      }
      await vault.disconnect().catch(() => new Notice('Check active connections in CIFER Vault.'));
    });
  }

  private review() {
    this.run('Checking folder…', async () => {
      const store = await this.sync.init();
      const session = this.plugin.session;
      if (!session) throw new ReviewError('Connect to CIFER first.');
      session.rooms = await session.vault.client.listRooms();
      const room = writable(session.rooms).find(r => r.id === this.room);
      if (!room) throw new ReviewError('The approved room is unavailable. Choose a writable destination.');
      const source = await selectSource(store.root, this.folder, this.attachments);
      const rule = makeRule(source, room, this.update);
      const list = await scan(store.root, source, this.stop.signal);
      const journal = await readJSON<{pending?: {name: string}}>(store.journal(room.id), {});
      if (this.closed) return;
      this.title('Review automatic sync');
      const card = this.body.createDiv({ cls: 'cf-card' });
      card.createDiv({ cls: 'cf-label', text: source.folder + ' → ' + room.name });
      hint(card, room.organisation + ' · ' + room.id);
      hint(card, 'Anyone or any assistant with access to this room may read these files. CIFER encrypts uploads on its server.');
      this.body.createDiv({ cls: 'cf-label', text: list.files.length + ' eligible now · ' +
        (this.attachments ? 'Notes and attachments' : 'Markdown only') + (list.skipped ? ' · ' + list.skipped + ' skipped' : '') });
      if (list.files.length) {
        const files = this.body.createDiv({ cls: 'cf-list' });
        for (const f of list.files) fileRow(files.createDiv({ cls: 'cf-row' }), f.path, f.size);
      } else hint(this.body, 'After starting sync, save a note with some text inside “' + source.folder + '”. Empty notes and notes outside this folder stay local.');
      hint(this.body, 'Current and future eligible files in this folder and its subfolders will upload automatically to the top of the room. Local deletions leave remote copies intact.');
      hint(this.body, this.update ? 'Earlier note versions move to CIFER Trash. Attachments and notes over 100,000 characters get numbered copies.'
        : 'Changed files get numbered copies. Each copy uses room storage.');
      hint(this.body, 'Sync runs while Obsidian is open and connected. Resume after restarting. Pause anytime from the CIFER status bar.');
      let retry = false;
      if (journal.pending) check(this.body, 'I checked “' + journal.pending.name + '” in CIFER. Retry if missing.', false, v => { retry = v; });
      const footer = this.body.createDiv({ cls: 'cf-footer' });
      button(footer, 'Back', () => this.home());
      button(footer, 'Start sync', () => this.run('Starting sync…', async () => {
        await confirmSource(store.root, source);
        await this.sync.start(rule, retry, this.stop.signal);
        this.folder = '';
        this.room = '';
        this.update = false;
        this.attachments = false;
        this.home();
      }), 'mod-cta');
    });
  }
}
