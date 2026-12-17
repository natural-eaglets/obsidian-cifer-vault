import { TFile, TFolder, parseLinktext, type App, type TAbstractFile } from 'obsidian';
import { fileProblem, isNote, supported, type Choice } from './transfer.ts';

export function eligible(file: TAbstractFile) {
  return file instanceof TFolder ? !file.isRoot() : file instanceof TFile && supported.test(file.path);
}

export function collect(app: App, sources: TAbstractFile[]): Choice[] {
  const found = new Map<string, Choice>();
  function add(file: TFile, select: boolean) {
    if (!supported.test(file.path) || file.path.split('/').some(p => p.startsWith('.'))) return;
    const { path, stat: { size } } = file;
    const problem = fileProblem(path, size);
    found.set(path, { path, size, problem, selected: !problem && (select || !!found.get(path)?.selected) });
  }
  function walk(entry: TAbstractFile, explicit: boolean) {
    if (!eligible(entry)) return;
    if (entry instanceof TFolder) {
      for (const child of entry.children) walk(child, false);
    } else if (entry instanceof TFile) {
      add(entry, explicit || isNote(entry.path));
      // Offer only direct non-note references. A folder never reaches outside
      // its own subtree. No note content is read during discovery.
      if (!explicit || !isNote(entry.path)) return;
      const info = app.metadataCache.getFileCache(entry);
      for (const ref of [...(info?.embeds ?? []), ...(info?.links ?? [])]) {
        const { path } = parseLinktext(ref.link);
        if (!path || /^(?:[a-z]+:|\/\/)/i.test(path)) continue;
        const dest = app.metadataCache.getFirstLinkpathDest(path, entry.path);
        if (dest && !isNote(dest.path)) add(dest, false);
      }
    }
  }
  for (const file of sources) walk(file, true);
  return [...found.values()].sort((a, b) => Number(isNote(b.path)) - Number(isNote(a.path)) || a.path.localeCompare(b.path));
}
