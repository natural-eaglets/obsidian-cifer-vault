import { addIcon, FuzzySuggestModal, Notice, Plugin, TFolder, type Menu, type TAbstractFile } from 'obsidian';
import type { Vault, RoomList } from '@cifer-security/vault';
import { collect, eligible } from './selection.ts';
import { DesktopSync } from './desktop-sync.ts';
import { SyncModal } from './sync-modal.ts';
import { ShareModal } from './modal.ts';

class PickFolder extends FuzzySuggestModal<TFolder> {
  constructor(private plugin: CiferPlugin) {
    super(plugin.app);
    this.setPlaceholder('Choose a folder to review for CIFER');
  }
  getItems() { return this.app.vault.getAllFolders().filter(f => !f.isRoot()); }
  getItemText(folder: TFolder) { return folder.path; }
  onChooseItem(folder: TFolder) { this.plugin.show([folder]); }
}

export default class CiferPlugin extends Plugin {
  session?: { vault: Vault; rooms: RoomList };
  readonly sync = new DesktopSync(this);
  private modal?: ShareModal | SyncModal;

  onload() {
    addIcon('cifer-vault-ring', '<circle cx="50" cy="50" r="37.5" fill="none" stroke="currentColor" stroke-width="21.25" stroke-dasharray="60.25 18.29" transform="rotate(-60 50 50)"/>');
    this.addRibbonIcon('cifer-vault-ring', 'Send to CIFER', () => this.current());
    this.addCommand({ id: 'send-note', name: 'Send current note to CIFER', callback: () => this.current() });
    this.addCommand({ id: 'send-folder', name: 'Send a folder to CIFER', callback: () => new PickFolder(this).open() });
    this.addCommand({ id: 'connection', name: 'Manage CIFER connection', callback: () => this.show([]) });
    this.addCommand({ id: 'auto-sync', name: 'Manage automatic folder sync', callback: () => this.showSync() });
    const add = (menu: Menu, entries: TAbstractFile[]) => {
      const folder = entries[0];
      if (entries.length === 1 && folder instanceof TFolder && eligible(folder)) {
        menu.addItem(item => item.setTitle('Sync folder to CIFER…').setIcon('refresh-cw').onClick(() => this.showSync(folder.path)));
      }
      if (entries.length && entries.every(eligible)) menu.addItem(item => item
        .setTitle('Send to CIFER…').setIcon('cifer-vault-ring').onClick(() => this.show(entries)));
    };
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => add(menu, [file])));
    this.registerEvent(this.app.workspace.on('files-menu', add));
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, _editor, info) => {
      if (info.file) add(menu, [info.file]);
    }));
  }

  private current() {
    const file = this.app.workspace.getActiveFile();
    if (file && eligible(file)) this.show([file]);
    else this.show([]);
  }

  show(entries: TAbstractFile[]) {
    if (this.modal) { new Notice('Finish the current CIFER action first.'); return; }
    const choices = collect(this.app, entries);
    if (entries.length && !choices.length) { new Notice('No supported files here. Choose notes, images or documents.'); return; }
    this.modal = new ShareModal(this, choices, () => { this.modal = undefined; });
    this.modal.open();
  }

  showSync(folder?: string) {
    if (this.modal) { new Notice('Finish the current CIFER action first.'); return; }
    this.modal = new SyncModal(this, folder, () => { this.modal = undefined; });
    this.modal.open();
  }

  async disconnect() {
    this.sync.stopAll();
    const current = this.session;
    this.session = undefined;
    try { await current?.vault.disconnect(); }
    catch { new Notice('Local session cleared. Confirm disconnection under Connect an AI in CIFER Vault.', 10000); }
  }

  onunload() {
    this.sync.stopAll(true);
    this.modal?.close();
    void this.disconnect();
  }
}
