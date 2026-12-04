# History, restore and deleted files

The server keeps every version of every file, and every deleted file. You can look at an older version, put it back, and restore a file you deleted.

In this version of ItSyncs, nothing removes old versions.

## The history of a note, in Obsidian

1. Open the note.
2. Run the command **ItSyncs: Show history of this note**.
3. Choose a version to read it. Choose **Show older versions** for more.

You can put an older version of a note's **text** back from here. It becomes the newest version; the versions in between stay in the history.

The plugin says so when it cannot do it:

| The plugin says | Do this |
| --- | --- |
| The server can't be reached | The history is on the server. Try again when the device is online |
| The note is not synced yet | Try again after it has synced |
| This note has changes that are not on the server yet | Try again after it has synced |
| The plugin can restore only a note's text | Restore other files, such as pictures, on the admin page |

## The history of any file, on the admin page

1. Open **History**.
2. Find the file, and choose it. You see its versions.
3. Choose a version to read it, or **Compare** to see what differs from the current version.
4. To put an earlier version back, restore it. That adds a new version on top. Nothing is removed.

A file that is not text, or that is very large, is not shown on the page. Restore the version, and open the file in Obsidian.

## Deleted files

When you delete a file in Obsidian, the delete is synced: the file goes away on your other devices too. On a device, the deleted file goes to the trash. The server keeps the file and its history.

To restore a deleted file:

1. On the admin page, open **Deleted files**.
2. Find the file, tick it, and choose **Restore selected**.

The file comes back on every device at the next sync. If another file has taken its name meanwhile, it is restored under another name, and the page says which.

### Many deletes at once

When devices delete more than 20 files in one day, the server stops deleting and asks you first. This protects you from a mistake, or from another tool that removed files from a vault.

- In the plugin, the files show as **Delete waiting for approval**. There is nothing to do on the device.
- On the admin page, open **Decisions**. For each request, choose to **delete** the files or to **restore** them. Nothing is decided by waiting, and there is no time limit.

## The whole vault, as it was at an earlier time

On the admin page, **Vaults** has **Restore to an earlier time**. Every file returns to its content and place at the time you choose. Files created later stay. Nothing is deleted, and an **undo point** is made first, so that you can undo the restore.

This is different from bringing back a backup of the server: [Bring a backup back](BACKUP-AND-UPDATES.md#3-bring-a-backup-back).

## Take the history with you

An export with `--history` writes every version of every file as ordinary files: [Export your notes](BACKUP-AND-UPDATES.md#4-export-your-notes).
