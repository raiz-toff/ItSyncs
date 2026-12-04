# What is synced, and what is not

## Synced

Your notes, and every other file in the vault: pictures, PDFs, audio, canvases, and files of other plugins that are stored among your notes.

## Never synced

These stay on each device. Sync never sends, deletes or renames them.

| What | Why |
| --- | --- |
| The settings folder `.obsidian` (or the name you gave it): themes, plugins, hotkeys, settings | Each device has its own windows, plugins and themes. A phone and a computer often need different ones. Set them up on each device |
| Obsidian's trash, `.trash` | The server keeps deleted files itself: [Deleted files](HISTORY.md#deleted-files) |
| Every other file and folder whose name starts with a dot, such as `.git` or `.DS_Store` | Obsidian does not show such files, and other tools keep their own data in them |
| Files the system writes by itself: `Thumbs.db`, `desktop.ini`, and the lock files of office programs (their names start with `~$`) | They belong to one computer |

A file with a name that no device can hold is not synced either. The plugin lists it under **Needs attention** and says what to change: [The plugin says a name is not accepted](TROUBLESHOOTING.md#the-plugin-says-a-name-is-not-accepted).

## Skipped folders

On each device you can name folders that are not synced **on that device**. Use it for a folder of large files that a phone does not need.

1. In Obsidian, go to Settings, **ItSyncs**, **Skipped folders**.
2. Choose **Add folder**, and choose the folder.

What skipping does:

- Skipping deletes nothing, on the device and on the server.
- Files of the folder that are already on the device stay. They only stop syncing there.
- Files of the folder that are on the server and not on the device are not downloaded. The plugin lists them under **Not on this device**.
- Your other devices sync the folder as before.

To sync the folder on this device again, choose **Sync "…" here again** beside it. Its files are downloaded from the server. Where a file on the device differs, both versions are kept.

**Take care with one thing:** moving a file *into* a skipped folder is different from skipping. The file leaves the part of the vault that this device syncs, so the device asks the server to delete it for your other devices. The file stays on this device, and the server keeps it under [Deleted files](HISTORY.md#deleted-files).

## The size limit

Each device has a limit for the size of one file. A larger file is not downloaded to that device. It stays on the server and on your other devices, and the plugin lists it under **Not on this device** as "Too large for this device".

- To change the limit: Settings, **ItSyncs**, **Advanced**, **Largest file on this device**, **Change**.
- On a phone, a file larger than 50 MB is not downloaded.
- Files that are already on the device stay, and changes you make on the device are sent as before.
- A higher limit does not download files at once. A file that was too large is downloaded the next time it changes on the server.

## One vault

A server has one vault in this version, and its name is `notes`. Every device you connect syncs that one vault.
