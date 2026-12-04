# How sync works

Each device keeps a full copy of your vault as ordinary files. When you change a note, the plugin sends the change to your server. The server keeps the new version, adds it to the history of the file, and tells your other devices. Each of them downloads the change the next time Obsidian is open there. No device talks to another device: everything goes through the server.

A change stays on the device until the server has confirmed it. So you can write without a connection: the changes wait, and are sent later. When two devices changed the same note, the server combines the changes if that is safe. If it is not, both versions are kept, one of them as a [conflict copy](CONFLICTS.md). Sync never throws a version away.

## What you see

The plugin shows one status. On a computer it is in the status bar at the bottom right. On a phone, the plugin's icon in Obsidian's menu opens its panel. The command **ItSyncs: Show sync status** opens the panel on every device.

| Status | It means |
| --- | --- |
| **Synced** | At the last check, everything this device syncs was the same here and on the server |
| **Syncing** | A change is being sent or received. You can keep writing |
| **Offline** | The server does not answer. What you write is saved here, and sent later |
| **Paused** | You paused sync on this device: [Pause](DEVICES.md#pause-sync-on-a-device) |
| **1 item needs attention** | One or more files wait for a choice of yours. Nothing is deleted while you decide: [Troubleshooting](TROUBLESHOOTING.md#sync-says-needs-attention) |

The panel has three lists:

- **Needs attention**: files that wait for a choice of yours. Each one says what happened, what is kept, and what you can do.
- **Not on this device**: files the server has and this device does not, with the reason for each.
- **Activity**: what sync did, newest first.

Every other status, with what to do: [Every message of the plugin](PROBLEM-CODES.md#sync-status).

## When it syncs

- **On a computer:** while Obsidian is open.
- **On a phone or tablet:** while Obsidian is open on the screen. There is no sync in the background.
- **Never while Obsidian is closed.** Open Obsidian and wait for "Synced" before you go offline, and after you wrote on another device.

To sync at once, open the panel and choose **Sync now**.

## What the server keeps

- The newest version of every file, as plain files in a folder (the **server folder**).
- Every older version of every file: the [history](HISTORY.md).
- Deleted files. They can be restored.
- The list of your devices.

The server never removes old versions in this version of ItSyncs, so its data only grows: [Disk space](DISK-SPACE.md).

## Read on

- [What is synced, and what is not](WHAT-IS-SYNCED.md)
- [Conflicts](CONFLICTS.md)
- [History, restore and deleted files](HISTORY.md)
- [Your devices](DEVICES.md)
