import { FileSystemAdapter, MarkdownView, Modal, Notice, setIcon } from 'obsidian';
import type { AvailableRoom, Vault } from '@cifer-security/vault';
import type CiferPlugin from './main.ts';
import { approve, newSession, openCifer, ORIGIN } from './connection.ts';
import { localReader } from './local.ts';
import { expired, fileName, isNote, review, ReviewError, send, writable, type Choice, type Outcome, type Read, type Review } from './transfer.ts';

export function size(n: number) {
  return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
}
const count = (n: number) => n + (n === 1 ? ' file' : ' files');
export function icon(parent: HTMLElement, name: string) {
  const el = parent.createSpan({ cls: 'cf-icon', attr: { 'aria-hidden': 'true' } });
  setIcon(el, name);
  return el;
}
export function button(parent: HTMLElement, text: string, action: () => void, cls = '') {
  const el = parent.createEl('button', { text, cls, attr: { type: 'button' } });
  el.onclick = action;
  return el;
}
export function hint(parent: HTMLElement, text: string) {
  return parent.createDiv({ cls: 'cf-hint', text });
}
function visit(url: string) {
  void openCifer(url).catch(() => new Notice('Could not open CIFER in your browser.'));
}
export function fileRow(target: HTMLElement, path: string, bytes: number, name?: string) {
  icon(target, isNote(path) ? 'file-text' : 'paperclip');
  const label = target.createDiv({ cls: 'cf-name' });
  label.createDiv({ text: name ?? fileName(path) });
  const renamed = name && name !== fileName(path);
  if (renamed) hint(label, 'Copy of ' + path).addClass('cf-renamed');
  else if (path.includes('/')) hint(label, path.slice(0, path.lastIndexOf('/')));
  target.createSpan({ cls: 'cf-size', text: size(bytes) });
  return label;
}

export class ShareModal extends Modal {
  private roomId = '';
  private controller = new AbortController();
  private working = false;
  private closed = false;
  private released = false;
  private get signal() { return this.controller.signal; }
  private get body() { return this.contentEl; }

  constructor(private plugin: CiferPlugin, private files: Choice[], private release: () => void) {
    super(plugin.app);
  }

  onOpen() {
    this.modalEl.addClass('cf-share');
    this.choose();
  }
  onClose() {
    this.closed = true;
    this.controller.abort();
    this.body.empty();
    if (!this.working) this.finish();
  }
  private finish() {
    if (this.released) return;
    this.released = true;
    this.release();
  }
  private run(action: () => Promise<void>) {
    if (this.working || this.closed) return;
    this.working = true;
    void action().catch(error => {
      if (this.closed) return;
      if (expired(error)) {
        void this.plugin.disconnect();
        this.choose('Access ended. Reconnect to review the destination.');
      } else this.choose(error instanceof ReviewError ? error.message : 'Could not check your files and room. Check your connection and try again.');
    }).finally(() => {
      this.working = false;
      if (this.closed) this.finish();
    });
  }

  private heading(title: string) {
    this.titleEl.empty();
    icon(this.titleEl, 'cifer-vault-ring');
    this.titleEl.createSpan({ text: title });
    this.body.empty();
  }
  private footer() { return this.body.createDiv({ cls: 'cf-footer' }); }
  private warning(message: string) { this.body.createDiv({ cls: 'cf-warning', text: message, attr: { role: 'alert' } }); }

  private choose(problem?: string) {
    const session = this.plugin.session;
    this.heading(this.files.length ? 'Send to CIFER' : 'CIFER Vault');
    if (problem) this.warning(problem);
    if (!this.files.length) button(this.body, 'Manage automatic folder sync', () => {
      this.close();
      this.plugin.showSync();
    });
    const selected = () => this.files.filter(f => f.selected);
    let summary: HTMLElement | undefined;
    let next: HTMLButtonElement | undefined;
    const update = () => {
      const chosen = selected();
      if (summary) summary.setText(count(chosen.length) + ' selected · ' + size(chosen.reduce((a, f) => a + f.size, 0)));
      if (next) next.disabled = !chosen.length || !this.roomId;
    };
    if (this.files.length) {
      const line = this.body.createDiv({ cls: 'cf-line' });
      summary = line.createDiv({ cls: 'cf-label' });
      const checks: HTMLInputElement[] = [];
      if (this.files.length > 1) {
        const controls = line.createDiv({ cls: 'cf-actions' });
        const setNotes = (include: boolean) => {
          for (const [i, f] of this.files.entries()) {
            f.selected = include && !f.problem && isNote(f.path);
            checks[i].checked = f.selected;
          }
          update();
        };
        if (this.files.some(f => isNote(f.path))) button(controls, 'Notes only', () => setNotes(true), 'cf-text');
        button(controls, 'Clear', () => setNotes(false), 'cf-text');
      }
      const list = this.body.createDiv({ cls: 'cf-list' });
      for (const file of this.files) {
        const row = list.createEl('label', { cls: 'cf-row' });
        const check = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': file.path } });
        checks.push(check);
        check.disabled = !!file.problem;
        check.checked = file.selected;
        check.onchange = () => { file.selected = check.checked; update(); };
        const name = fileRow(row, file.path, file.size);
        if (file.problem) hint(name, file.problem).addClass('cf-renamed');
      }
      if (this.files.some(f => isNote(f.path))) hint(this.body, 'Notes include properties, comments and link text. Only checked files will be copied.');
    }
    const card = this.body.createDiv({ cls: 'cf-card' });
    const header = card.createDiv({ cls: 'cf-line' });
    const label = header.createDiv({ cls: 'cf-label' });
    icon(label, session ? 'circle-check' : 'lock-keyhole');
    label.createSpan({ text: session ? 'Connected to CIFER' : 'Connect a CIFER room' });
    if (!session) {
      const p = card.createDiv({ cls: 'cf-hint' });
      p.appendText('In your browser, choose a room and turn on ');
      p.createEl('strong', { text: 'Allow adding new files' });
      p.appendText('. Leave Manage files off.');
      hint(card, 'CIFER identifies desktop connections as “An unverified local app”. Approve only the request you start here.');
      if (!this.files.length) hint(card, 'After connecting, right-click a note or folder and choose Send to CIFER.');
      const footer = this.footer();
      button(footer, 'Cancel', () => this.close());
      button(footer, 'Connect to CIFER', () => this.run(() => this.connect()), 'mod-cta');
    } else {
      button(header, 'Disconnect', () => this.run(async () => {
        this.heading('Disconnecting…');
        await this.plugin.disconnect();
        this.roomId = '';
        if (!this.closed) this.choose();
      }), 'cf-text');
      hint(card, session.rooms.connected_by + ' · Until ' + session.rooms.connection_ends);
      const rooms = writable(session.rooms);
      if (rooms.length) {
        const pick = card.createEl('select', { cls: 'dropdown cf-rooms', attr: { 'aria-label': 'Destination room' } });
        if (!rooms.some(r => r.id === this.roomId)) this.roomId = rooms.length === 1 ? rooms[0].id : '';
        if (rooms.length > 1) pick.createEl('option', { value: '', text: 'Choose a destination room' });
        for (const r of rooms) {
          const same = rooms.filter(x => r.name === x.name && r.organisation === x.organisation).length > 1;
          pick.createEl('option', { value: r.id, text: r.name + ' · ' + r.organisation + (same ? ' · ' + r.id : '') });
        }
        pick.value = this.roomId;
        pick.onchange = () => { this.roomId = pick.value; update(); };
      } else {
        this.roomId = '';
        this.warning('No approved room accepts files. Disconnect and reconnect with “Allow adding new files” enabled.');
      }
      if (this.files.length) {
        const footer = this.footer();
        button(footer, 'Cancel', () => this.close());
        next = button(footer, 'Review files', () => {
          const room = rooms.find(r => r.id === this.roomId);
          if (room && selected().length) this.run(() => this.prepare(session.vault, room));
        }, 'mod-cta');
      } else {
        hint(this.body, 'Right-click a note or folder and choose Send to CIFER. Closing Obsidian clears the local session.');
        button(this.footer(), 'Done', () => this.close(), 'mod-cta');
      }
    }
    update();
  }

  private async connect() {
    this.heading('Approve in your browser');
    hint(this.body, 'Choose a room, turn on “Allow adding new files” and approve the connection. Return here to review your files.');
    hint(this.body, 'Nothing is uploaded during sign-in. Keep this window open.');
    button(this.footer(), 'Cancel', () => this.close());
    const vault = newSession();
    try {
      const rooms = await approve(vault, this.signal);
      if (!this.closed) {
        this.plugin.session = { vault, rooms };
        this.choose();
        return;
      }
    } catch {
      if (!this.closed) this.choose('Connection did not finish. Check your browser or try connecting again.');
    }
    await vault.disconnect().catch(() => new Notice('Check active connections under Connect an AI in CIFER Vault.'));
  }

  private reader(): Read {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new ReviewError('This plugin needs a desktop vault on disk.');
    const read = localReader(adapter.getBasePath());
    return async path => {
      const bytes = await read(path);
      if (isNote(path)) {
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
          if (leaf.view instanceof MarkdownView && leaf.view.file?.path === path && leaf.view.getMode() === 'source') {
            const saved = new TextDecoder().decode(bytes).replace(/\r\n/g, '\n');
            const editor = leaf.view.getViewData().replace(/\r\n/g, '\n');
            if (saved !== editor) throw new ReviewError('“' + path + '” has unsaved changes. Wait for Obsidian to save, then review it again.');
          }
        }
      }
      return bytes;
    };
  }

  private async prepare(vault: Vault, room: AvailableRoom) {
    this.heading('Checking files and room…');
    hint(this.body, 'Checking for existing filenames. Nothing has been uploaded.');
    button(this.footer(), 'Cancel', () => this.close());
    const read = this.reader();
    const items = await review(vault.client, room, this.files, read, this.signal);
    if (this.closed) return;
    this.heading('Review your upload');
    const dest = this.body.createDiv({ cls: 'cf-card' });
    dest.createDiv({ cls: 'cf-label', text: room.name + ' · ' + room.organisation });
    hint(dest, 'Room ID ' + room.id);
    hint(dest, 'People and AI connections with access to this room may read these copies.');
    const renamed = items.some(i => i.name !== fileName(i.path));
    if (renamed) this.warning('Some filenames changed to keep copies separate. Links inside notes stay unchanged.');
    const list = this.body.createDiv({ cls: 'cf-list' });
    for (const item of items) fileRow(list.createDiv({ cls: 'cf-row' }), item.path, item.size, item.name);
    hint(this.body, 'Files go to the top of the room. CIFER encrypts them on its server. Obsidian originals stay here and later edits stay local.');
    const footer = this.footer();
    button(footer, 'Back', () => this.choose());
    button(footer, 'Send ' + count(items.length), () => this.run(() => this.upload(vault, room, items, read)), 'mod-cta');
  }

  private async upload(vault: Vault, room: AvailableRoom, items: Review[], read: Read) {
    this.heading('Sending to ' + room.name);
    const progress = this.body.createEl('progress', { attr: { max: items.length, value: 0 } });
    const status = this.body.createDiv({ cls: 'cf-hint', attr: { role: 'status' } });
    hint(this.body, 'Closing this window stops the queue after the current file.');
    const stop = button(this.footer(), 'Stop after this file', () => {
      this.controller.abort();
      stop.disabled = true;
      stop.setText('Stopping…');
    });
    const outcome = await send(vault.client, room, items, read, this.signal, index => {
      status.setText((index + 1) + ' of ' + items.length + ' · ' + items[index].name);
      progress.value = index;
    });
    if (outcome.reconnect) void this.plugin.disconnect();
    if (this.closed) {
      new Notice('CIFER · ' + count(outcome.receipts.length) + ' verified. ' + (outcome.problem ?? ''), 8000);
      return;
    }
    this.results(room, outcome);
  }

  private results(room: AvailableRoom, outcome: Outcome) {
    const { receipts, problem, interrupted } = outcome;
    this.heading(problem ? 'Upload stopped' : interrupted ? 'Queue stopped' : 'Upload verified');
    if (problem) this.warning(problem);
    if (!this.files.length) button(this.body, 'Manage automatic folder sync', () => {
      this.close();
      this.plugin.showSync();
    });
    this.body.createDiv({ cls: 'cf-label', text: count(receipts.length) + ' verified in ' + room.name });
    if (receipts.length) {
      const list = this.body.createDiv({ cls: 'cf-list' });
      for (const receipt of receipts) {
        const row = list.createDiv({ cls: 'cf-row' });
        icon(row, 'circle-check');
        row.createDiv({ cls: 'cf-name', text: receipt.name });
        if (receipt.url) button(row, 'Open', () => visit(receipt.url!), 'cf-text');
      }
      hint(this.body, 'CIFER confirmed the size and SHA-256 checksum of each file listed above.');
    }
    const footer = this.footer();
    button(footer, 'Done', () => this.close());
    button(footer, 'Open room', () => visit(ORIGIN + '/#/rooms/' + room.id), 'mod-cta');
  }
}
