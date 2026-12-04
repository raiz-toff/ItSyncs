# Plugin safety and release

**Packages**: `plugin`, `plugin-host`, `obsidian-host`, `plugin-e2e`, `plugin-host-e2e`, new files in `ui/src/device` · **Written**: 2026-12-03

What the plugin must do before real notes are synced with it. Nothing here changes the engine, the protocol or the server.

## The rules every part follows

1. No content of the person is lost or silently overwritten.
2. No delete and no move is sent that the person did not make.
3. Nothing in the vault is read for sync, written or sent before the person has confirmed the first sync.
4. Where two ways are left, the smaller change is taken.
5. Sync never stops without saying so. Every state in which sync does not run has its own words in the status bar, the panel and the settings, and one button that says what to do.

## Part 1. Path rules in the plugin (requests R3, R4, R5 of spec 004)

- **S1** The device asks `platformProblem(path, platform, { root })` of `@obsidockd/sync-rules` whether it can hold a path. `root` is the vault's real folder when Obsidian tells it, so the length limit of Windows follows the real folder. The host keeps two rules of its own: a hidden path is never held (Obsidian does not list it), and a path that is not in NFC is never held.
- **S2** `whyNotHere(path, options)` gives the reason as one sentence, for the panel. A file the server holds and this device cannot hold says which name and why, and names a close name that every platform can hold. Nothing is renamed without the person.
- **S3** What stays on a device is `localOnly(path, { settingsFolder })`: Obsidian's settings folder also under another name, `.trash`, every name that starts with a dot, `Thumbs.db`, `desktop.ini`, `$RECYCLE.BIN`, and office lock files (`~$...`). Such a file is not sent and not deleted. A copy of it that an older version sent stays on the server and is not taken or deleted by this device.
- **S4** A name the vault refuses (`pathProblem`) shows its sentence in the panel.

## Part 2. Other sync tools on the same vault

- **S5** The plugin looks for signs of another sync tool at each start of sync and before the first sync. It reads only: the vault folder's own path, a fixed list of marker names in the top folder, and two files of Obsidian's settings folder (`community-plugins.json`, `core-plugins.json`). It changes nothing of another tool.
- **S6** Signs: the vault folder is inside iCloud Drive, OneDrive, Dropbox, Google Drive, pCloud, MEGA, Nextcloud, Box or Proton Drive (by its path); Syncthing markers (`.stfolder`, `.stignore`, `.stversions`); Dropbox, Nextcloud/ownCloud, Resilio, Google Drive and Synology markers; a `.git` folder together with an enabled git plugin; Obsidian's own Sync core plugin; and enabled community sync plugins (list in `other-sync.ts`).
- **S7** Each finding is named with what was seen and what can go wrong. The main danger is said first: a tool that removes files from this device to save space, or that puts back older files, looks to sync exactly like the person deleting or changing them.
- **S8** Sync does not start while a finding is new. The person must tick "I understand" and choose "Sync anyway". The choice is kept for this vault, for these findings. A new finding asks again. The status says that sync waits, and a notice with one button opens the question. Sync is never blocked without these words.
- **S9** The settings list what was found, with a button to read it again.

## Part 3. First-sync preview and wrong-vault warning

- **S10** After pairing and before anything is sent, taken or written, the plugin shows: files only here, only on the server, different in both places, the same in both places, each with count and size, the total to send and to take, and what will be done with each group. Nothing is deleted in any group.
- **S11** The server's list comes from a read-only route (`POST /device/files`, request R8). The local side is Obsidian's own file list. Files with one path in both places are compared by size, and by SHA-256 when the sizes are equal. The work is done in small steps with a pause between them, shows its progress, and can be left at any time. 
- **S12** Warnings that need a tick before "Start first sync" works: (a) both sides hold 20 or more files and fewer than one in ten of the smaller side has a path in common ("these look like two different vaults"); (b) this vault is empty and the server holds 50 or more files; (c) the server's vault is empty and this vault holds 50 or more files.
- **S13** When the server cannot list its files (an older server, or no connection), the dialog says so in plain words, shows the local numbers, and still requires the person to start. It never guesses.
- **S14** The record of the pairing says `consent` only after "Start first sync". Until then no database is made and no sync request is sent.

## Part 4. Pause and resume

- **S15** "Pause sync" stops sending and receiving at once. It is in the status bar (a switch beside the status), in the settings (a toggle), in the panel's status (a button) and in the command palette.
- **S16** The pause is kept for this vault and outlives a restart of Obsidian. While paused, the status bar, the ribbon, the panel and the settings all say "Paused", with how to resume.
- **S17** Pausing ends the run of sync in the same way as closing Obsidian does. Resuming starts it as a start of Obsidian does: every change made meanwhile, here or on the server, is found and synced. Nothing is dropped.
- **S18** "Sync now" while paused does not sync. It says that sync is paused and offers "Resume".

## Part 5. From the test-vault guard to consent

- **S19** One build-time constant, `RELEASE_BEHAVIOUR` in `packages/plugin/build.mjs`, off by default, chooses between two behaviours. Both are tested in the built plugin.
- **S20** Off (today): the plugin syncs only in a vault whose top folder holds `ITSYNCS-TEST-VAULT.md` with the first line `I am a test vault`. When the note is missing, unreadable or changed: the status bar and the panel say "Test-vault note missing", one notice with one button explains what to do, the settings say the same, and nothing of the vault is read or written. When the note is back, sync starts by itself, without a restart and without a button.
- **S21** On (release): no marker note. At the first start in a vault one screen says that this is an early version, what that means, and that a backup must exist, with a link to Obsidian's own page on backups. "I have a backup. Continue" is kept for this vault. Until then the plugin does nothing in the vault and the status says so. The question is not asked again in that vault.

## Part 6. A build people can install

- **S22** `npm run plugin:release` writes `dist/release/<version>/` with `main.js`, `manifest.json`, `styles.css`, `versions.json`, and a copy of the licence and the README. The version is read from one place: `packages/plugin/manifest.json`. The script fails when `packages/plugin/package.json`, `versions.json` or the manifest disagree, or when the manifest breaks a rule of Obsidian's directory that a script can check.
- **S23** The folder is what a GitHub release needs for BRAT and for Obsidian's directory: the three files as release assets under a tag equal to the version. Nothing is published by the script.

## Part 7. Small things

- **S24** After the size limit is raised, files that were too large before are taken. (Engine: request R9.)
- **S25** History shows the device's name for a version when the server tells it. (Server: request R10.)

## Out of scope

- The plugin's final name and ID (owner's decision, see the report).
- Settings sync, encryption, sharing.
