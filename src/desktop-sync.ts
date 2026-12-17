import { FileSystemAdapter, Notice } from 'obsidian';
import type CiferPlugin from './main.ts';
import { saveJSON, storeFor, type Store } from './sync-storage.ts';
import { authorized, loadRules, summary, type Rule } from './sync.ts';
import { expired, ReviewError } from './transfer.ts';
import { explain, watch } from './watch.ts';

type Runner = { stop: AbortController; done: Promise<void> };

export class DesktopSync {
  rules: Rule[] = [];
  status = new Map<string, string>();
  running = new Map<string, Runner>();
  onChange?: () => void;
  private store?: Store;
  private badge?: HTMLElement;
  private closed = false;
  private plugin: CiferPlugin;
  constructor(plugin: CiferPlugin) { this.plugin = plugin; }

  async init() {
    if (!this.store) {
      const adapter = this.plugin.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter)) throw new ReviewError('Choose a desktop vault stored on this device.');
      const store = await storeFor(adapter.getBasePath());
      this.rules = await loadRules(store);
      this.store = store;
    }
    return this.store;
  }
  private changed() {
    if (this.closed) return;
    if (this.running.size) {
      if (!this.badge) {
        this.badge = this.plugin.addStatusBarItem();
        this.badge.addClass('mod-clickable');
        this.badge.onclick = () => this.plugin.showSync();
      }
      this.badge.setText('CIFER · ' + this.running.size + ' syncing');
    } else { this.badge?.remove(); this.badge = undefined; }
    this.onChange?.();
  }

  async start(rule: Rule, retry: boolean, signal: AbortSignal) {
    const store = await this.init();
    const session = this.plugin.session;
    if (!session || !authorized(session.rooms, rule)) throw new ReviewError('Reconnect to the approved destination first.');
    const path = rule.source.folder;
    for (const r of this.rules) {
      const other = r.source.folder;
      if (path.startsWith(other + '/') || other.startsWith(path + '/')) throw new ReviewError('This folder overlaps with ' + other + '. Remove that sync first.');
    }
    if (this.running.has(path)) throw new ReviewError('This folder is already syncing.');
    const rules = [...this.rules.filter(r => r.source.folder !== path), rule];
    await saveJSON(store.rules, rules);
    this.rules = rules;
    if (signal.aborted || this.closed || session !== this.plugin.session) return;
    this.status.set(path, 'Checking saved files…');
    const stop = new AbortController();
    const done = watch(store, session.vault.client, rule, {
      signal: stop.signal, retry,
      report: ({ stats, waiting }) => {
        const empty = stats && !stats.added && !stats.updated && !stats.unchanged &&
          !stats.queued && !stats.skipped && !stats.conflicts.length;
        const message = empty ? 'Waiting for a note with text in “' + path + '”.' : stats ? summary(stats) : waiting!;
        if (stats && (stats.updated || stats.added)) new Notice('CIFER · ' + path + ' · ' + message);
        this.status.set(path, message);
        this.changed();
      },
    }).catch(error => {
      if (stop.signal.aborted || this.closed) return;
      const reason = explain(error);
      this.status.set(path, reason);
      new Notice('CIFER paused ' + path + '. ' + reason, 10000);
      if (expired(error)) void this.plugin.disconnect();
    }).finally(() => {
      this.running.delete(path);
      this.changed();
    });
    this.running.set(path, { stop, done });
    this.changed();
  }

  async pause(path: string) {
    const job = this.running.get(path);
    if (!job) return;
    job.stop.abort();
    this.status.set(path, 'Paused');
    await job.done;
  }
  async remove(path: string) {
    await this.pause(path);
    const store = await this.init();
    const remaining = this.rules.filter(r => r.source.folder !== path);
    await saveJSON(store.rules, remaining);
    this.rules = remaining;
    this.status.delete(path);
  }
  stopAll(unload = false) {
    this.closed = unload || this.closed;
    for (const path of this.running.keys()) void this.pause(path);
  }
}
