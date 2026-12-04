# ItSyncs

A plugin for Obsidian that keeps a vault the same on all your devices, through your own server. It is an early version: keep a backup of your notes. Its id is `itsyncs`. It is not made by Obsidian and not affiliated with Obsidian.

## Is it safe?

- **It asks once, before it does anything.** When you turn it on in a vault for the first time, one screen says that this is an early version, that there is no end-to-end encryption, and that you need a backup. Until you tick "I have a backup of this vault" and press Continue, nothing in the vault is read, changed or sent.
- **Sync is not a backup.** A mistake made on one device is copied to the others. Keep a backup of the vault that does not depend on this plugin.
- **Nothing happens before you start the first sync.** After connecting, the plugin shows what the first sync will do: how many files are only here, only on the server, different or the same. It warns when the two sides look like two different vaults, or when one side is empty and the other is large. Until you press "Start first sync", nothing is sent, taken or written. The first sync deletes nothing.
- **It looks for other sync tools on the vault.** iCloud Drive, OneDrive, Dropbox, Google Drive and other cloud folders, Syncthing, Obsidian Sync, Self-hosted LiveSync, Remotely Save, git plugins and others. A cloud tool that removes files to save space looks to sync like you deleting them. When a sign is found, sync does not start until you have read what was found and chosen "Sync anyway". The plugin changes nothing of the other tool.
- **You can pause it.** The switch beside the status in the status bar, "Pause sync" in the settings, or the commands "Pause sync" and "Resume sync". A pause outlives a restart. Nothing is lost while it is paused.
- Hidden files, the settings folder (`.obsidian`, or the name you gave it), the trash, and files a system writes by itself (`Thumbs.db`, `desktop.ini`, office lock files) are never synced.
- A file that another device deleted goes to the trash of your computer.

## What it sends, and where

- **Network use**: the plugin talks to one server only, the one you connect it to. It sends the files of the vault and what is needed to sync them. It sends nothing to anyone else: no telemetry, no ads, no update checks.
- **An account is needed**: there is no service to sign up for. You need your own ItSyncs server, and a code from its admin page to connect a device.
- **Files outside the vault**: none are read or written. The plugin reads the path of the vault's folder as text, to see whether it is inside a cloud folder.
- It does not update itself.

## Install it

[Install the plugin](../../docs/INSTALL-PLUGIN.md) says how to get the plugin, with BRAT or by hand, and [Connect a device](../../docs/CONNECT-A-DEVICE.md) how to connect it. You need your own server first: [Install with Docker](../../docs/INSTALL-DOCKER.md). All guides: [docs](../../docs/README.md).

## When something looks wrong

Nothing here deletes your files. If in doubt, pause sync, and make a copy of the vault's folder.

| You see                                                                       | Do this                                                                                                                                           |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Not started"                                                                 | You have not answered the first screen yet. Press **Read and choose**, or run the command "Connect to a server". Tick the box, and press Continue |
| "Waiting for your answer"                                                     | Another sync tool was found on the vault. Press **Review**, read it, and choose                                                                   |
| "Paused"                                                                      | You paused sync. Press **Resume sync**                                                                                                            |
| "First sync not started"                                                      | Run the command "Connect to a server", look at the numbers, and press **Start first sync**                                                        |
| "No server answers at ..."                                                    | Is the server running? Is the address right? On a phone: is Tailscale on?                                                                         |
| "That code does not match, or it has expired" or "This code was already used" | Make a new code on the admin page                                                                                                                 |
| "This address starts with "http", which is not secure"                        | Use the address that starts with `https`. Plain `http` works only for `127.0.0.1` and `localhost`, so only on the server's own computer           |
| "Set up the server first"                                                     | Open the server's address in a browser and choose a password. The device then goes on by itself                                                   |
| "Server asks to wait"                                                         | Nothing. It goes on by itself                                                                                                                     |
| "A secure connection to the server could not be made"                         | The device does not trust the server's certificate. Use Tailscale, or a real domain                                                               |
| "Offline" for more than a minute                                              | Open the panel, press the round arrow (**Sync now**). Run the command "Test the connection"                                                       |
| "1 item needs attention", or a larger number                                  | Open the panel and look at the list **Needs attention**. Each item says what happened, what is kept, and what you can do. Waiting is always safe  |
| "Another window syncs this vault"                                             | The same vault is open twice. Close one window                                                                                                    |
| "Sync stopped"                                                                | Copy the details for support (below), and report the problem. Then press **Sync now**                                                             |
| "Device full: sync paused"                                                    | Make room, then press **Try now**. Your changes are kept                                                                                          |
| "Update needed"                                                               | Update the plugin. If it is up to date, the server's owner updates the server. Your files and unsent changes are kept                             |
| "Connect again"                                                               | The server no longer accepts this device. Run the command "Connect to a server" with a new code. Your files are kept                              |
| A file named like `plan (conflict from Phone, 2026-12-02 14.05).md`           | A conflict copy: the file was changed in two places, and both versions are kept. Run the command "Show conflicts", compare them, and keep one     |
| A folder `.sync-tmp` in the vault                                             | It is the plugin's own. It should be empty. If it is not, leave it, and send the details for support                                              |

More, with the reasons: [Troubleshooting](../../docs/TROUBLESHOOTING.md), and [every message of the plugin](../../docs/PROBLEM-CODES.md).

### Copy the details for support

1. Open the command palette (Ctrl+P, or Cmd+P on a Mac).
2. Run **ItSyncs: Copy details for support**.
3. Paste it into a message or a file.

The details have codes, counts and times. They have no names of files, no text of notes, no server address, no code and no token. Send the last lines of the server's log too (`docker compose logs --tail 100`). Say what you did, what you expected, what you saw, and the time.

## Remove it

- **Disconnect**: Settings, ItSyncs, Advanced, Disconnect. Your files stay. The server still lists the device until its owner removes it on the admin page.
- Then switch the plugin off, and delete its folder.
- The plugin's database stays in Obsidian's own storage. It holds parts of your notes, and it goes when you clear Obsidian's data.

## A release folder

`npm run plugin:release` writes `dist/release/<version>/` with `main.js`, `manifest.json`, `styles.css` and `versions.json`. The version is written in one place, `packages/plugin/manifest.json`. For testers who use BRAT, make a GitHub release whose tag equals the version and attach the first three files. The script publishes nothing.

One constant in `packages/plugin/build.mjs`, `RELEASE_BEHAVIOUR`, chooses between two builds. It is on: the plugin asks once in each vault whether you have a backup, and does nothing before you answer. The other build is the test build, `node packages/plugin/build.mjs --test-build`, which `npm run try` makes: it works only in a vault that holds the note of a test vault (`TRY-IT.md`).

## What is not in this version

- Settings, themes and plugins are not synced.
- No end-to-end encryption.
- The comparison before the first sync needs a server that can list its files. With an older server the screen says so and shows this device's numbers only.
- After you raise the size limit, a file that was too large before is downloaded when it next changes on the server, not at once.
- History shows "a device" where the server does not tell the device's name.
- Nothing syncs while Obsidian is closed. No plugin can do that on a phone.

---

## For developers

| Path                | What it is                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `src/`              | Everything but the entry. It names no Obsidian, no browser and no Node, and the repository's checks hold it to that |
| `obsidian/main.ts`  | The entry: the one file that names Obsidian and the browser                                                         |
| `obsidian/names.ts` | Fails the build when a name we call is not in the `obsidian` package (1.14.4)                                       |
| `build.mjs`         | One file with esbuild. Fails when anything but our own MIT packages would get in                                    |
| `release.mjs`       | The release folder. Fails when the versions disagree or the manifest breaks a rule of Obsidian's directory          |
| `../plugin-e2e`     | The **built** plugin in a fake Obsidian, with the real server in a process of its own                               |

What is reused: `plugin-host` (driver, vault adapter, timers, HTTP and hint client), `plugin-store` (IndexedDB), `device-core`, `protocol`, `ui` (every screen and word) and `obsidian-host` (Obsidian's controls). New here: the vault over Obsidian's API (`vault-io.ts`), the guard, pairing, the record of the pairing, the log, the activity record, and what the panel needs to know of the store and the server's answers (`watch.ts`). `sync-rules` has the path rules, the names of conflict copies and the merge of notes, for device and server.

**The path rules** are the server's own provisional ones (NFC and lower case). A test compares the two. **The merge** is new and careful: line by line, only for `.md`, only where the two changes have an unchanged line between them, and only when properties, code fences and tables are whole afterwards. Everything else becomes a conflict copy.

**The token** is in `saveLocalStorage`, outside the vault. `data.json` is not used.

```sh
npm run plugin:build
node --test "packages/plugin/dist/test/*.test.js" "packages/sync-rules/dist/test/*.test.js"
node --test "packages/plugin-e2e/dist/test/*.test.js"           # about six minutes
ITSYNCS_KILLS=200 node --test packages/plugin-e2e/dist/test/kills.test.js
```
