# CIFER Vault

Send a note and its attachments to a CIFER Vault room, or keep a folder of Markdown notes up to date there. You choose the files and the room. People and AI assistants with access to that room can read the copies.

For example, sync a folder called **Research** to your project room. Save an interview summary there and leave your personal journal elsewhere in the vault. The summary goes to the room. The journal stays local.

**Desktop only** · Obsidian 1.14.4 or newer · A [CIFER Vault account](https://app.vault.cifer.network/) and an internet connection are required. The plugin works on the free plan. [Paid storage is optional](https://ai-vault.cifer.network/#pricing).

## Send one note

1. Right-click a saved note in the file explorer and choose **Send to CIFER…**. You can also use the ribbon icon or search for **CIFER Vault** in the command palette.
2. Check the files you want to send. Directly linked attachments start unchecked. Links to other notes stay as text.
3. Choose **Connect to CIFER**. Check that your browser opened `https://app.vault.cifer.network`. Choose a dedicated room and turn on **Allow adding new files**. This connection also grants read and download access to that room. Leave **Manage files** off for simple uploads.
4. CIFER may call this connection **An unverified local app**. Only approve a request you started. Keep the dialog open, then return to Obsidian after approval.
5. Choose **Review files** and check the organization, room and filenames. Select **Send** and wait for **Upload verified**. A manual send makes a separate copy, even if you previously sent the file.

To send a folder once, right-click a subfolder and choose **Send to CIFER…**. The picker includes supported files in nested folders. Only Markdown notes start checked.

## Sync a folder automatically

1. Create a dedicated subfolder in your vault. Right-click it and select **Sync folder to CIFER…**. A sync always starts inside a subfolder.
2. Connect as above and select the room. Leave attachments off for Markdown only. Including attachments adds every supported file in that folder and its subfolders, even files with no links from notes.
3. Select **Review sync**. Check the destination and file list. **Start sync** authorizes uploads of existing files and future saves in that folder. Signing in alone leaves sync off.
4. Save a note with text inside the folder. Obsidian shows **CIFER · 1 syncing** in the status bar. The plugin checks for saved changes about every five seconds and waits for edits to settle.

Click the status bar indicator or use **Manage automatic folder sync** to pause or resume. A pause lets a transfer already in progress finish. To stop watching a folder, pause it and choose **Remove**. Restarting Obsidian requires reconnecting and resuming.

If you want to sync while Obsidian is closed, see the optional [headless companion](HEADLESS.md). Pause desktop sync before using the companion for the same folder.

### What changes in the room?

| When you… | Result in CIFER |
| --- | --- |
| Save a new file | The copy appears at the top level of the room. Folder paths and links are not rebuilt. |
| Save identical content | Automatic sync skips a file when it has a matching receipt. |
| Edit a synced file | By default the next copy gets a number, such as `Plan (2).md`. Each version uses storage. |
| Rename or delete a local file | The prior remote copy stays in the room. A new path counts as a new file. |
| Edit a note after its remote copy was moved or removed | Sync flags the conflict and pauses. Check the room before resuming. |

To replace tracked Markdown notes, grant **Manage files** during connection and check **Update synced Markdown notes in place**. This grants broader file management rights in the selected room. The plugin checks the original before updating it. The previous version goes to CIFER Trash. Attachments and notes that exceed the UTF-8 edit limit of 100,000 characters get numbered copies.

## Privacy and access

- **Files sent.** Transfers are one-way from your device to CIFER. Markdown includes properties, comments, link text and URLs. The plugin never fetches linked websites. Sending a file does not grant a new person or assistant access to your room.
- **Network.** The plugin contacts `app.vault.cifer.network` over HTTPS for account authorization, room and file checks, transfers and disconnection. Browser approval uses OAuth with PKCE and a temporary callback on `127.0.0.1`. The plugin can check room details and filenames before you confirm. It can download a tracked original to verify an update or resolve an interrupted transfer.
- **Processing.** CIFER receives the original bytes over HTTPS and encrypts them on the server. The service stores account information and logs file access and changes. The plugin includes no client analytics or ads. See the [CIFER privacy policy](https://ai-vault.cifer.network/privacy/) and [service terms](https://app.vault.cifer.network/terms.html).
- **Outside the vault.** Folder settings, destination names, checksums, timestamps, file IDs and locks live in `~/.cifer-obsidian/` on this device. Keeping this data separate prevents a synced vault from activating a rule on another device. Removing a rule leaves receipts in place to avoid duplicate uploads. The desktop plugin keeps the login session in memory. The optional command-line companion has its own saved session.
- **Disconnect.** Choose **Manage CIFER connection → Disconnect**. The plugin also attempts to revoke the connection on unload. If the app closes unexpectedly, check active grants under **Connect an AI** in CIFER. Disconnecting stops future access through that connection. Copies already sent remain in the room.

## Limits and troubleshooting

- Empty files are skipped. Give a new note some text and save it inside the selected folder. A title alone can leave the Markdown file empty.
- Files must be at most 50 MiB. A connection can add up to 60 files per hour. Images, PDFs, documents, spreadsheets and media are supported alongside Markdown. See the [file rules](src/transfer.ts) for extensions.
- Hidden files, symbolic links, hard links and some recognizable credential files are excluded. These checks cannot catch every secret. Only select content suitable for the people and assistants in the destination room.
- If an upload cannot be confirmed, check the room before retrying. The plugin verifies file sizes and SHA-256 checksums against CIFER receipts. A saved receipt helps sync avoid uploading the same copy twice.
- For help, open an issue in this repository with the app and plugin versions and steps to reproduce. Keep private notes, room identifiers, sign-in links and tokens out of reports.

## Install from a release

Download `main.js`, `manifest.json` and `styles.css` from the same GitHub release. Place the three files inside `.obsidian/plugins/cifer-vault/` in your chosen vault. In **Settings → Community plugins**, enable community plugins for that vault and turn on **CIFER Vault**. Only install builds you trust. [Read about plugin security](https://obsidian.md/help/plugin-security).

## Build and test

Use Node.js 24 and npm 11. Run these commands in the repository root.

```sh
npm ci
npm run lint
npm test
```

`npm run build` type-checks the project, produces the desktop `main.js` and builds the separate companion in `dist/`. Tests use temporary vaults, simulated rooms and a local callback. They do not require a CIFER account. The desktop release contains only `main.js`, `manifest.json` and `styles.css`.

## License and dependencies

The plugin and companion source in this repository use the [MIT license](LICENSE). The desktop bundle includes the [CIFER Vault Node SDK](https://ai-vault.cifer.network/sdk/vault-0.5.2.tgz) 0.5.2, pinned by integrity hash in `package-lock.json`. The SDK is proprietary and excluded from the MIT license. CIFER operates the hosted service separately. This integration is independent of Obsidian.
