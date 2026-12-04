# Conflicts

A **conflict** is a file that was changed in two places before the two could sync, where the changes could not be combined. ItSyncs keeps **both versions**: the file, and a **conflict copy** beside it. Nothing is thrown away, and nothing has to be decided at once.

## How a conflict copy looks

The conflict copy is an ordinary file in the same folder. Its name says where it came from and when:

```text
plan.md
plan (conflict from Pixel 8, 2026-12-02 14.05).md
```

It syncs to all your devices like every other file.

## When changes are combined instead

For notes (files that end in `.md`), the server first tries to combine the two changes. It does so only when that is safe: the changes are in different parts of the note, with a line between them that nobody changed, and the note's properties, code blocks and tables are whole afterwards. The **Activity** list then says **Auto-merged**, and the version from your device is in the file's [history](HISTORY.md).

Everything else becomes a conflict: two changes close together in a note, and every change to a file that is not a note, such as a picture or a PDF.

## Settle a conflict

You can keep both files for as long as you like. To settle a conflict, choose which version stays.

### In Obsidian

1. Run the command **ItSyncs: Show conflicts**. The list shows each file that has a conflict copy.
2. Choose **Compare** to see the two versions side by side.
3. Choose one:
   - **Keep this device's version** or **Keep the server's version**: the note stays as you chose, and the conflict copy is deleted.
   - **Keep the conflict copy's version**: the note gets the text of the conflict copy, and the conflict copy is deleted.
   - **Keep both**: nothing changes.

The version you do not keep stays in the file's history on the server, and the deleted conflict copy goes to the trash of the device. This works for the text of notes. For other files, open both, and delete the one you do not want in Obsidian.

### On the admin page

1. Open **Conflicts**. The list shows every conflict of the vault.
2. Open one to compare the file and its conflict copy.
3. Choose **Keep the file** or **Keep the conflict copy**.

The version you do not keep stays in the history, and the conflict copy goes to **Deleted files**. Both can be restored.

## If you cannot choose now

The plugin and the admin page say why, and nothing is changed. The usual reasons:

- One of the two files has a change that is not on the server yet. Wait for "Synced", and try again.
- The device is offline. Try again when it is online.
- The note is open in the editor. Close it, and try again.

All messages: [Every message of the plugin](PROBLEM-CODES.md#choices).

## Fewer conflicts

- Wait for "Synced" before you close Obsidian on one device and write on another.
- On a phone, open Obsidian for a moment before you start to write, so that it downloads what changed.
- Use one sync tool for one vault.
