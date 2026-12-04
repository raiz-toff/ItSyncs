<p align="center">
  <img src="../packages/admin-web/assets/app-icon-192.png" width="96" height="96" alt="ItSyncs logo">
</p>

# ItSyncs guides

ItSyncs keeps your Obsidian notes the same on all your devices, through a server of your own. This is an early version: keep a backup of your notes.

## Start here

Three steps take you from nothing to a device that syncs:

1. **[Install the server](INSTALL-DOCKER.md)** with Docker. About 5 minutes.
2. **[Install the plugin](INSTALL-PLUGIN.md)** in Obsidian, on each device.
3. **[Connect a device](CONNECT-A-DEVICE.md)** with a code from the server.

Then, on the first day: [set up the backup](BACKUP-AND-UPDATES.md#1-back-up).

## Getting started

| I want to | Read |
| --- | --- |
| Put the server on a computer that is always on | [Install ItSyncs with Docker](INSTALL-DOCKER.md) |
| Put the plugin on a computer, a phone or a tablet | [Install the plugin](INSTALL-PLUGIN.md) |
| Connect a device to the server | [Connect a device](CONNECT-A-DEVICE.md) |
| Connect a phone to a server at home | [Connect a phone with Tailscale](PHONE-WITH-TAILSCALE.md) |
| Understand the screen before the first sync, with a vault I already have | [Your first sync](FIRST-SYNC.md) |

## Everyday use

| I want to know | Read |
| --- | --- |
| How sync works, and what the status means | [How sync works](HOW-SYNC-WORKS.md) |
| What is synced, what is not, skipped folders and the size limit | [What is synced, and what is not](WHAT-IS-SYNCED.md) |
| What a conflict copy is, and how to settle a conflict | [Conflicts](CONFLICTS.md) |
| How to see an older version, put it back, or restore a deleted file | [History, restore and deleted files](HISTORY.md) |
| How to use several devices, rename one, pause sync, or remove a lost one | [Your devices](DEVICES.md) |

## The admin page

| I want to | Read |
| --- | --- |
| Know what each page of the admin page is for | [The admin page](ADMIN-PAGE.md) |
| Sign in, and get back in after I lost the password, the phone, or everything | [Sign in to the admin page](SIGN-IN.md) |

## Running the server

| I want to | Read |
| --- | --- |
| Make backups, check them, bring one back | [Backup, restore, export and updates](BACKUP-AND-UPDATES.md) |
| Get my notes out as ordinary files | [Export your notes](BACKUP-AND-UPDATES.md#4-export-your-notes) |
| Update the server | [Updating the server](BACKUP-AND-UPDATES.md#5-updating-the-server) |
| Know how the server tells me of a new version, what it asks GitHub, and how to turn that off | [New versions](BACKUP-AND-UPDATES.md#new-versions) |
| Move the server to a new computer | [Move to a new computer](BACKUP-AND-UPDATES.md#6-move-to-a-new-computer) |
| Use my own domain or reverse proxy, or change the address | [HTTPS for the server](HTTPS.md) |
| See every setting | [Settings of the server](SETTINGS.md) |
| Know how much disk space I need, and what happens when the disk is full | [Disk space](DISK-SPACE.md) |
| See whether the server runs well, and read its messages | [Health and logs](SERVER-HEALTH.md) |
| Look up a command | [Commands](COMMANDS.md) |

## When something is wrong

| What | Read |
| --- | --- |
| Something does not work | [Troubleshooting](TROUBLESHOOTING.md) |
| The plugin shows a message | [Every message of the plugin](PROBLEM-CODES.md) |
| A backup or a restore gave a message | [What the answers mean](BACKUP-AND-UPDATES.md#7-what-the-answers-mean) |
| I want to ask for help | [Get help, and report a problem](GET-HELP.md) |

## Good to know

| What | Read |
| --- | --- |
| Short answers: encryption, phones, other sync tools, how to leave | [Questions and answers](FAQ.md) |
| What is protected, from whom, and what is not | [Security model](SECURITY-MODEL.md) |
| The words ItSyncs uses | [Words](GLOSSARY.md) |
| Versions, and the names of the server's image | [Versions](VERSIONS.md) |
| What changed in each version | [Changelog](../CHANGELOG.md) |
| I used a test version before 0.1.0, under its earlier name | [The new name](RENAME.md) |

## For developers

- Try everything on one computer from the source, with test vaults and without Docker: [`TRY-IT.md`](../TRY-IT.md).
- The server's package: [`packages/server-app/README.md`](../packages/server-app/README.md). The plugin's package: [`packages/plugin/README.md`](../packages/plugin/README.md).
- Build the server's image yourself: [Build the server from the source](INSTALL-DOCKER.md#build-the-server-from-the-source).
