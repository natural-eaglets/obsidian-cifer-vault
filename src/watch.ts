import { setTimeout as delay } from 'node:timers/promises';
import { expired, ReviewError } from './transfer.ts';
import { syncOnce, type Counts, type Rule } from './sync.ts';
import { BusyError, type Store } from './sync-storage.ts';

export function explain(err: unknown) {
  if (expired(err)) return 'Access ended. Connect to CIFER again.';
  return err instanceof ReviewError ? err.message : 'Could not check the folder or room. Check your connection and local permissions.';
}

export type WatchEvent = { stats?: Counts; waiting?: string };
type Observer = (event: WatchEvent) => void;
type WatchOptions = {
  signal: AbortSignal; report: Observer; retry?: boolean; interval?: number; settleMs?: number;
};

// Serial passes work on headless Linux, macOS, and external changes that
// Obsidian's editor events can miss. An idle pass uses only file metadata.
export async function watch(store: Store, client: Parameters<typeof syncOnce>[1], rule: Rule,
  { signal, report, retry, interval = 5000, settleMs = 3500 }: WatchOptions) {
  let checked = 0;
  let first = true;
  let delayed = 0;
  while (!signal.aborted) {
    let next = interval;
    try {
      const checkAccess = Date.now() - checked >= 300_000;
      const stats = await syncOnce(store, client, rule, { signal, settleMs, checkAccess, retry: retry && first });
      if (signal.aborted) break;
      if (checkAccess) checked = Date.now();
      delayed = 0;
      report({ stats });
      if (stats.rateLimited) next = Math.max(next, 60_000);
      if (stats.conflicts.length) throw new ReviewError('Copy changed or moved in CIFER. Check ' + stats.conflicts[0] + ' before resuming.');
    } catch (err) {
      if (signal.aborted) break;
      if (expired(err) || (err instanceof ReviewError && !(err instanceof BusyError))) throw err;
      // Failed local or metadata reads may be retried. A failed upload has a
      // pending receipt and can never be blindly replayed on this path.
      delayed = Math.min(delayed + 1, 5);
      next = Math.min(120_000, interval * 2 ** delayed);
      report({ waiting: 'Check failed. Retrying in ' + Math.ceil(next / 1000) + ' seconds.' });
    }
    first = false;
    try { await delay(next, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}
