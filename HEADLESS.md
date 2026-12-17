# CIFER for Obsidian without the desktop app

CIFER reads saved files from one subfolder of a local vault. It works on macOS and Linux with Node.js 22 or newer. Keep the process running while you want to sync. No launch service is installed.

## First run

Pause desktop sync for the same folder before starting. The companion has its own sign-in. It can keep working after you quit Obsidian. Keep the terminal process running and press Control-C to stop.

Build the companion from this repository with Node.js 24. Run the following from the project root. Replace the example vault path and room ID with your own. The current directory is the default vault, and CIFER is the default subfolder.

~~~sh
npm ci
npm run build
node dist/cifer-obsidian.cjs preview --vault "/path/to/vault" --folder CIFER
node dist/cifer-obsidian.cjs connect
node dist/cifer-obsidian.cjs rooms
node dist/cifer-obsidian.cjs watch --vault "/path/to/vault" --folder CIFER --room "ROOM_ID"
~~~

Use the printed device code only for a request you began. Follow the instructions on your own trusted browser and enable **Allow adding new files**. This also grants the connection read and download access to the room. Device approval lasts up to 24 hours. For a computer with a local browser, use **connect --local** instead. Browser approval offers longer durations, up to 30 days. The CLI never asks for a password in Terminal.

To run the guided flow on a computer with a browser, use the following command.

~~~sh
node dist/cifer-obsidian.cjs start --vault "/path/to/vault" --folder "Projects/Shared"
~~~

## Commands

| Command | When to use it |
| --- | --- |
| preview | See eligible files before connecting. This reads file metadata only. |
| connect | Start or reuse the terminal connection. |
| rooms | Show writable room names, IDs and grant expiry. |
| sync | Send one batch of changes, then exit. |
| watch | Send existing files and look for changes every five seconds until stopped. |
| disconnect | Revoke the terminal connection and clear its local credentials. Stop watch first. |

Use the room ID for repeatable jobs. A unique writable room name also works. For **sync** and **watch**, supplying the folder and room authorizes the transfer without another prompt. Use **preview** first.

- By default, only Markdown notes in that folder and all its subfolders are included. Properties, comments and links are part of the note. Add **--attachments** to also include supported documents, images and media in the tree, including unlinked files.
- New or changed files go to the room root. Existing names get numbers. With **--update** and **Manage files** permission, the command updates eligible tracked Markdown files in place. CIFER retains the prior versions in Trash. Large notes, files outside the UTF-8 edit limits and attachments get separate copies. Local renames create new copies. No local deletion removes a remote file.
- Room readers, including AI connections, may see uploaded content. SDK transfers use HTTPS and CIFER encrypts the files on its server. Check your selection for sensitive content.
- A write without a confirmed receipt stops the run. Check the room. The next run attempts to verify a matching copy. Use **--retry** only after checking that the transfer is missing. Restore a changed or moved destination, or choose a new room to leave the old copy untouched.
- A single pass returns exit code 0 for success, 1 for errors and 2 for queued, skipped or conflicting files. Use another pass for queued files. The watcher waits for recent saves to settle, retries temporary read failures and pauses on conflicts or invalid permissions. Reconnect when approval ends.
- On POSIX systems, keep the private `~/.cifer-obsidian/` directory accessible only to your OS user. It stores the CLI session, file hashes, timestamps, destination names and file IDs. Credentials are in a private session file. Do not copy the directory into a vault or share it. Desktop and terminal connections are authorized separately and share upload receipts on the same machine.

## Using a remote Obsidian vault

If you already run [Obsidian Headless Sync](https://obsidian.md/help/sync/headless), point **--vault** at its local working directory. Obsidian handles the remote mirror. This tool handles the selected folder’s one-way transfer to CIFER. Obsidian advises against running desktop Sync and Headless Sync on the same device. Their service requires an Obsidian Sync subscription. CIFER can also operate directly on local files without it.
