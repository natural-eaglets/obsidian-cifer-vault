import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createVault, sessionStore, type RoomList, type Vault } from '@cifer-security/vault';
import { ORIGIN, approve } from './connection.ts';
import { selectSource, scan } from './scan.ts';
import { privateDir, storeFor } from './sync-storage.ts';
import { makeRule, summary, syncOnce } from './sync.ts';
import { ReviewError, writable } from './transfer.ts';
import { explain, watch } from './watch.ts';

const help = [
  'CIFER for Obsidian · one-way folder sync',
  '',
  '  cifer-obsidian start      [--vault PATH] [--folder NAME] [--attachments]',
  '  cifer-obsidian preview    [--vault PATH] [--folder NAME] [--attachments]',
  '  cifer-obsidian connect    [--local]',
  '  cifer-obsidian rooms',
  '  cifer-obsidian sync       --room ID_OR_NAME [options]',
  '  cifer-obsidian watch      --room ID_OR_NAME [options]',
  '  cifer-obsidian disconnect',
  '',
  'On a Mac, start guides you through sign-in, room selection and watching.',
  'Use preview to list eligible local files without signing in or sending anything.',
  'The vault defaults to the current directory and the folder defaults to CIFER.',
  'Connect uses a device code. On this Mac, --local opens a browser instead.',
  'Approve Allow adding new files for a dedicated room. Use rooms to get its ID.',
  '',
  'Both sync (one pass) and watch (until Ctrl+C) send existing and future notes',
  'in the chosen folder and its subfolders, including Markdown properties.',
  '  --vault PATH       Local Obsidian vault directory',
  '  --folder NAME      Relative subfolder, for example Projects/Shared',
  '  --attachments      Also send supported documents, images and media in that tree',
  '  --update           Replace tracked Markdown when possible. Needs Manage files.',
  '  --retry            Retry an unconfirmed change after checking the room',
  '',
  'By default each edit creates a numbered copy. Deletions stay local.',
  'Desktop and CLI connections are separate. Credentials stay outside the vault.',
].join('\n');

function options(args: string[]) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, tokens: false,
      options: { vault: { type: 'string' }, folder: { type: 'string' }, room: { type: 'string' },
        attachments: { type: 'boolean' }, update: { type: 'boolean' }, retry: { type: 'boolean' },
        local: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help || !args.length) return { command: 'help', values };
    const command = positionals[0];
    const common = ['vault', 'folder', 'attachments'];
    const flags: Record<string, string[]> = {
      start: common, preview: common, connect: ['local'], rooms: [], disconnect: [], help: [],
      sync: [...common, 'room', 'update', 'retry'], watch: [...common, 'room', 'update', 'retry'],
    };
    if (positionals.length !== 1 || !Object.hasOwn(flags, command) ||
      Object.keys(values).some(key => !flags[command].includes(key))) throw new Error();
    if ((command === 'watch' || command === 'sync') && !values.room?.trim()) throw new Error();
    return { command, values };
  } catch { throw new ReviewError('Invalid command or options. Run cifer-obsidian --help. Sync and watch require --room.'); }
}

function displayRooms(rooms: RoomList, out: (line: string) => void) {
  out('Access ends ' + rooms.connection_ends);
  const allowed = writable(rooms);
  if (!allowed.length) out('No writable room. Disconnect and reconnect with Allow adding new files.');
  for (const r of allowed) out(r.id + '  ' + r.name + ' · ' + r.organisation + (r.can_manage_files ? ' · Add and manage' : ' · Add'));
}

async function launch(url: string) {
  if (new URL(url).origin !== ORIGIN) throw new Error();
  await new Promise<void>((resolve, reject) => {
    execFile(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [url], { timeout: 15_000 },
      err => err ? reject(new Error('Could not open the browser.')) : resolve());
  });
}

type Runtime = { signal: AbortSignal; ask?: (q: string) => Promise<string>; out: (line: string) => void; vault?: Vault; home?: string };
async function guided(vault: Vault, runtime: Runtime, base: string, folder: string, attachments: boolean) {
  const { out, signal } = runtime;
  const store = await storeFor(base, runtime.home);
  const source = await selectSource(store.root, folder, attachments);
  const preview = await scan(store.root, source, signal);
  out('CIFER · ' + store.root + '/' + folder);
  out('This will send existing and future ' + (attachments ? 'notes and supported attachments' : 'Markdown notes') +
    ' in this folder and subfolders, including properties and comments.');
  out('Deleting or renaming a local file leaves its prior CIFER copy in the room.');
  out(preview.files.length + ' eligible now · ' + preview.skipped + ' skipped');
  for (const f of preview.files) out('  ' + f.path);
  if (!runtime.ask && !process.stdin.isTTY) throw new ReviewError('Start requires an interactive terminal. Use watch for unattended runs.');
  const terminal = runtime.ask ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  const ask = runtime.ask ?? ((prompt: string) => terminal!.question(prompt, { signal }));
  let rule;
  try {
    out('Select Allow adding new files in CIFER. Manage files also enables in-place Markdown edits.');
    if ((await ask('Connect to CIFER in your browser? [y/N] ')).trim().toLowerCase() !== 'y') return 0;
    const rooms = await approve(vault, signal, launch);
    const targets = writable(rooms);
    out('Access ends ' + rooms.connection_ends);
    if (!targets.length) throw new ReviewError('No writable room. Disconnect and approve Allow adding new files.');
    targets.forEach((r, n) => out('  ' + (n + 1) + '. ' + r.name + ' · ' + r.organisation + ' · ' + r.id));
    const selected = targets[Number(await ask('Room number (Enter to cancel) ')) - 1];
    if (!selected) return 0;
    const update = selected.can_manage_files === true &&
      (await ask('Update synced Markdown in place and keep earlier versions in Trash? [y/N] ')).trim().toLowerCase() === 'y';
    rule = makeRule(source, selected, update);
    out('Destination · ' + selected.name + ' · ' + selected.organisation);
    out(update ? 'Attachments and long notes get numbered copies.' : 'Edits create numbered copies.');
    out('Readers and AI connections with room access may read these files.');
    if ((await ask('Start automatic sync? [y/N] ')).trim().toLowerCase() !== 'y') return 0;
  } finally { terminal?.close(); }
  return follow(store, vault, rule, runtime, false);
}

async function follow(store: Awaited<ReturnType<typeof storeFor>>, vault: Vault, rule: ReturnType<typeof makeRule>, runtime: Runtime, retry?: boolean) {
  const { signal, out } = runtime;
  out('Watching saved files. Press Ctrl+C to stop.');
  let last = '';
  await watch(store, vault.client, rule, { signal, retry, report: ({ stats, waiting }) => {
    const line = stats ? summary(stats) : waiting!;
    if (line !== last || stats?.added || stats?.updated) out(line);
    last = line;
  } });
  return 0;
}

export async function cli(args: string[], runtime: Runtime): Promise<number> {
  const { command, values } = options(args);
  const { signal, out, home } = runtime;
  if (command === 'help') { out(help); return 0; }
  const base = resolve(values.vault ?? process.cwd());
  const folder = values.folder ?? 'CIFER';
  if (command === 'preview') {
    const root = await realpath(base);
    const result = await scan(root, await selectSource(root, folder, !!values.attachments), signal);
    out('Local preview · ' + root);
    for (const file of result.files) out(file.path + ' · ' + file.size + ' bytes');
    out(result.files.length + ' eligible · ' + result.skipped + ' skipped · no files sent');
    return 0;
  }

  const vault = runtime.vault ?? createVault({ store: sessionStore(ORIGIN, await privateDir(home)) });
  if (command === 'start') return guided(vault, runtime, base, folder, !!values.attachments);
  if (command === 'disconnect') {
    try { await vault.disconnect(); }
    catch { throw new ReviewError('Could not confirm disconnection. Check Connect an AI in CIFER Vault.'); }
    out('Headless CIFER connection ended.');
    return 0;
  }
  if (command === 'connect') {
    out('Choose a room and approve Allow adding new files. Enable Manage files only for --update.');
    if (values.local) {
      displayRooms(await approve(vault, signal, launch), out);
    } else {
      const start = await vault.connect({ mode: 'device' });
      if ('rooms' in start) displayRooms(start.rooms, out);
      else {
        out('Open ' + start.url + ' on a trusted device.');
        out('Enter ' + start.userCode + ' only for this request. Waiting for approval…');
        const cancel = () => { void vault.disconnect().catch(() => {}); };
        if (signal.aborted) { await vault.disconnect(); return 130; }
        signal.addEventListener('abort', cancel, { once: true });
        try { displayRooms(await vault.wait(), out); }
        finally { signal.removeEventListener('abort', cancel); }
      }
    }
    return 0;
  }
  if (command === 'rooms') { displayRooms(await vault.client.listRooms(), out); return 0; }

  const store = await storeFor(base, home);
  const source = await selectSource(store.root, folder, !!values.attachments);
  const rooms = writable(await vault.client.listRooms());
  const match = rooms.find(r => r.id === values.room);
  const named = rooms.filter(r => r.name === values.room);
  const dest = match ?? (named.length === 1 ? named[0] : undefined);
  if (!dest) throw new ReviewError('Choose a writable, unambiguous room ID from cifer-obsidian rooms.');
  const rule = makeRule(source, dest, !!values.update);
  out(source.folder + ' → ' + dest.name + ' · ' + dest.organisation + ' · ' + dest.id);
  if (command === 'sync') {
    const stats = await syncOnce(store, vault.client, rule, { signal, retry: values.retry, checkAccess: true });
    out(summary(stats));
    return stats.conflicts.length || stats.queued || stats.skipped ? 2 : 0;
  }
  return follow(store, vault, rule, runtime, values.retry);
}

export async function main() {
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  const log = (s: string) => process.stdout.write(s.replace(/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu, '') + '\n');
  try { process.exitCode = await cli(process.argv.slice(2), { signal: stop.signal, out: log }); }
  catch (err) {
    if (stop.signal.aborted) return;
    const renew = (err as {code?: string})?.code === 'RECONNECT' ? ' Use cifer-obsidian connect to renew access.' : '';
    console.error(explain(err).replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ') + renew);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
