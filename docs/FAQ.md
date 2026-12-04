# Questions and answers

- [Is it end-to-end encrypted?](#is-it-end-to-end-encrypted)
- [Can the owner of the server read my notes?](#can-the-owner-of-the-server-read-my-notes)
- [Does it work on phones?](#does-it-work-on-phones)
- [How is it different from other ways to sync?](#how-is-it-different-from-other-ways-to-sync)
- [How fast is the first sync?](#how-fast-is-the-first-sync)
- [Can several people share one server?](#can-several-people-share-one-server)
- [Can I have several vaults?](#can-i-have-several-vaults)
- [Are settings, themes and plugins synced?](#are-settings-themes-and-plugins-synced)
- [Can I use it together with iCloud, Dropbox or Syncthing?](#can-i-use-it-together-with-icloud-dropbox-or-syncthing)
- [Does it send anything to anyone else?](#does-it-send-anything-to-anyone-else)
- [Does the server contact anyone?](#does-the-server-contact-anyone)
- [Is sync a backup?](#is-sync-a-backup)
- [What does it cost?](#what-does-it-cost)
- [Which computers can run the server?](#which-computers-can-run-the-server)
- [How do I leave?](#how-do-i-leave)

## Is it end-to-end encrypted?

No. The notes are encrypted on their way, by HTTPS. On the server they are stored as they are, as plain files. So the server, and whoever runs it, can read them.

What that means for you: run the server yourself, or use only a server of somebody you trust with every note. Keep backups of the server as private as the notes. [The security model](SECURITY-MODEL.md) says what is protected and what is not.

## Can the owner of the server read my notes?

Yes. Whoever has the admin password, is administrator on the server's computer, or holds a backup file can read every note and every older version.

## Does it work on phones?

Yes: on Android, on an iPhone and on an iPad. A phone syncs only while Obsidian is open on its screen. There is no sync in the background, because phones do not allow it to a plugin. That is the same for every sync plugin of Obsidian. [Connect a phone with Tailscale](PHONE-WITH-TAILSCALE.md) has the steps.

## How is it different from other ways to sync?

**Obsidian Sync.** It is Obsidian's own paid service. Your notes are kept on Obsidian's servers, end-to-end encrypted, and it also syncs settings. ItSyncs runs on a server of yours, is not end-to-end encrypted, and syncs no settings.

**Self-hosted LiveSync.** Both are self-hosted. LiveSync is a plugin that syncs through a CouchDB database that you run, and it can encrypt end to end. ItSyncs has a server of its own with an admin page, and no end-to-end encryption.

**Remotely Save.** It is a plugin that needs no server of its own: it syncs to storage you already have, such as S3, Dropbox or WebDAV. ItSyncs needs its server, and that server keeps every version of every file.

**Syncthing.** It syncs any folder directly between your devices, without a server, and it is not made for Obsidian. ItSyncs is a plugin inside Obsidian, so it is the same on every device Obsidian runs on, and everything goes through one server that keeps the history.

Each of these is a good choice for somebody. Use one of them for a vault, not two.

## How fast is the first sync?

It depends on the number of files.

## Can several people share one server?

Not as separate people. A server has one admin account and one vault. Everybody whose device is connected syncs that same vault, and the admin can read all of it. For two people with separate notes, run two servers.

## Can I have several vaults?

A server has one vault in this version. Its name is `notes`.

## Are settings, themes and plugins synced?

No. The settings folder `.obsidian` stays on each device. [What is synced](WHAT-IS-SYNCED.md#never-synced) says why.

## Can I use it together with iCloud, Dropbox or Syncthing?

Not on the same vault. Two sync tools on one vault can undo each other's work. The plugin looks for signs of another tool, and asks you before it syncs beside one.

## Does it send anything to anyone else?

Your notes go nowhere else. The plugin talks to one server only: the one you connect it to. The server sends your notes to your connected devices and to nobody else. There is no telemetry and there are no ads.

## Does the server contact anyone?

One thing, and you can turn it off. Once a day the server asks GitHub for the number of the newest release of ItSyncs, so that the admin page can tell you when there is a newer version. The request sends nothing about the installation: no version, no id of your server, nothing about your devices or your notes. Like every request on the internet, it shows GitHub the internet address it comes from. The server contacts nobody else, and it never updates itself.

To turn it off: **Settings**, **New versions**, the switch **Check for new versions**, or the setting `ITSYNCS_UPDATE_CHECK`. [New versions](BACKUP-AND-UPDATES.md#new-versions) says exactly what is asked.

## Is sync a backup?

No. A mistake made on one device is copied to the others. The server's history helps you undo it, but the server's disk can fail too. Make [backups of the server](BACKUP-AND-UPDATES.md#1-back-up), and keep a backup of your vault that does not depend on ItSyncs.

## What does it cost?

Nothing. ItSyncs is free software. The server is under the AGPL-3.0 licence, and the plugin under the MIT licence. You pay for the computer the server runs on.

## Which computers can run the server?

A computer with Linux and Docker, with an Intel or AMD processor or a 64-bit ARM one. The guides are written for Linux. Docker Desktop on Windows and on a Mac was not tried.

## How do I leave?

Your notes are ordinary files on each of your devices, and they stay there when you remove the plugin. To take the server's copy with you, with or without the history of every file: [Export your notes](BACKUP-AND-UPDATES.md#4-export-your-notes). Then [remove the plugin](INSTALL-PLUGIN.md#remove-the-plugin-from-a-device) and [the server](INSTALL-DOCKER.md#stop-and-remove).
