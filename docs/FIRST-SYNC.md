# Your first sync

After a device is [connected](CONNECT-A-DEVICE.md), the plugin does not start to sync at once. It first compares the vault on the device with the vault on the server, and shows you what the first sync will do. Nothing is sent, downloaded or changed until you press **Start first sync**.

**The first sync deletes nothing**, on the device and on the server.

## The screen "Before the first sync"

The plugin counts the files in four groups:

| Group | What the first sync does with it |
| --- | --- |
| **Only on this device** | They are sent to the server |
| **Only on the server** | They are downloaded to this device |
| **Different in both places** | Both versions are kept: one of them as a [conflict copy](CONFLICTS.md) |
| **The same in both places** | They are left as they are |

Read the numbers. Do they fit what you expect? Three examples:

- **Your first device, with all your notes, and a new server.** Everything is "Only on this device". All of it is sent to the server.
- **A second device with an empty vault.** Everything is "Only on the server". All of it is downloaded.
- **A second device that already holds a copy of the same notes.** Most files are "The same in both places", and nothing is copied twice. Files you changed on one side are "Different in both places", and you get both versions.

The buttons:

- **Start first sync** starts it.
- **Compare again** counts once more, for example after you changed something.
- **Choose folders to skip on this device** lets you leave folders out on this device before anything is downloaded: [What is synced](WHAT-IS-SYNCED.md#skipped-folders).

If you close the screen without starting, the status says "First sync not started". The command **ItSyncs: Connect to a server** shows the screen again.

## The warnings

The plugin warns you when the numbers look like a mistake. Each warning has a box to tick before you can start.

| The plugin says | It means | Do this |
| --- | --- | --- |
| **These look like two different vaults** | No file here, or nearly none, has the same path as a file on the server | If you opened the wrong vault in Obsidian, stop here. If the two sets of notes belong together, tick the box: they become one vault on every device. Nothing is deleted, but taking them apart again is work |
| **This vault is empty**, and the server holds many files | Everything will be downloaded into this vault | Right for a new device. If you meant to open another vault in Obsidian, stop here |
| **The server is empty**, and this vault holds many files | Everything will be sent to the server | Right for your first device. If you meant another server, stop here |
| **Another sync tool on this vault** | The plugin found signs of iCloud Drive, OneDrive, Dropbox, Syncthing, Obsidian Sync or another sync tool on this vault | Use one sync tool for one vault. Turn the other one off for this vault, or move the vault out of the folder it syncs. Two tools on one vault can undo each other's work |
| The two sides **were not compared** | The server did not answer, or did not give its list of files | Check the connection, and choose **Compare again** |

## While it runs

The status shows "First sync", with the number of files compared. You can keep using Obsidian. You can also choose **Continue in the background**, or close Obsidian: the first sync goes on the next time Obsidian is open.

How long it takes depends on the number of files.

When it is done, the plugin says "The first sync has finished. It deleted nothing." If files were different in both places, it offers **Review conflicts**: [Conflicts](CONFLICTS.md).

## A vault you already have, on several devices

Many people come with the same notes on a laptop and a phone already. This order is the safe one:

1. Make a backup of the vault on each device. A copy of the vault's folder is enough.
2. Connect the device whose notes are the newest. Wait for "Synced".
3. Connect the next device. Read the numbers. "The same in both places" should be the largest group.
4. Look at the conflicts afterwards, and keep the version you want of each.

If you can, start the other devices with an empty vault. The first sync then brings every note from the server, and there is nothing to compare.

Turn off every other sync tool for this vault before you start.
