# The admin page: what each screen offers, and why

**Packages**: `admin-web`, `ui-admin`, `server-app/src/admin` · **Written**: 2026-12-03

The admin page is how the owner runs the server. This spec says what each screen offers. The
engine (spec 001), the sign-in (spec 002), backup, export and updates (spec 003) and the path rules
(spec 004) are not changed by it.

## The four promises

1. **Nothing is shown as working that is not.** A button either does its job, or it is not there.
   Where something cannot be done on the page, one sentence says so and says what to do today.
2. **No action loses data without a clear question first.** The question names what happens.
   A restore never writes over a file: where the place is taken, the file comes back under another
   name, and the page says which.
3. **Every state is drawn**: loading, empty, failed and not found. A wait is visible where the
   person pressed.
4. **One name per idea**, in plain short English. A raw code is shown only under "Details for support".

## Words

| Idea | The one name | Why |
|---|---|---|
| Two versions that could not be combined | **Conflict**, with **the file** and **the conflict copy** | The word every sync product uses |
| A phone or computer | **Device** | |
| One set of notes | **Vault** | Obsidian's word |
| Earlier versions of a file | **History** | |
| The list of newest changes | **Activity** | |
| Files that were deleted | **Deleted files** | See below |
| This page | **Admin page** | "This page" is used inside a sentence on the page itself |
| Giving a device access | **Connect a device**, with a **connect code** | "Pair" is jargon |
| What waits for the owner | **Needs attention** | |
| The vault's files on the server's disk | **Server folder** | "Disk version" is jargon |

**"Deleted files", not "Trash".** Three reasons. Obsidian Sync, which most owners know, calls its
list "Deleted files". A trash is something that is emptied, by hand or after 30 days, and this
server removes nothing. And Obsidian already has a trash on each device (the plugin puts a file
there when another device deleted it), so "Trash" would be a second thing with the same name.

## Screens

### Overview
One sentence on top, what needs attention, the devices, the vaults, the newest activity.
With no vault or no device it offers the first step. A disk that is nearly full is one of the
things that need attention.

### Devices
A table of devices: name, state, last seen. Add (connect), rename, connect again, remove.

- The details say, in sentences: when it was last seen, how far it is behind, what it waits to
  send, and what needs attention on it. The last problem and the last refusal are told as a reason
  and a next step. The raw codes and the sync format are under "Details for support".
- Connecting shows a code and a QR code. When the check for the device fails, the screen says so
  and offers "Try again". It never turns for ever.
- An address of a device that is gone shows "not found" with a way back.

### Vaults
The list of vaults, each with its state. The sheet of one vault shows its storage (see Storage),
"Restore to an earlier time", and a link to its deleted files.

- **Creating a vault is not offered on the page.** A vault is named in the server's settings and
  opened when the server starts. The page says so in one sentence and shows the steps. *Why not
  built*: the core opens vaults before its machine starts and has no action to open one later
  (request E2).
- **Export** is shown only when the server offers it (spec 003). Until then one sentence says that
  every file is a plain file in the server folder, which can be copied.

### Storage (on Vaults)
For each vault and for all together:

- **Files now**: how many, and their size.
- **History**: the size of earlier versions of files that still exist.
- **Deleted files**: how many, and the size of what a restore would bring back.
- **Free on the disk**: free and total space of the disk that holds the data.

A content that several versions share is counted once, in the first of these groups that uses it.
So the three sizes add up to what the vault really keeps.

The server stops taking new changes when the free space falls below 5 % of the disk or below 1 GB,
whichever is more (the disk guard, spec 001 FR-025). The page warns **before** that: at twice that
amount it says how much is left and at what point syncing stops. When the guard is on, it says
that devices keep their changes, and that nothing was removed.

*Why no "free up space" button*: this server keeps every version and has no setting to remove old
ones (retention belongs to spec 003). The page says so, and says what works today: a larger disk,
or more free space on this one.

### Deleted files
One list per vault. For each file: its name and folder, when it was deleted and by which device,
and its size.

- **Search** by a part of the name or folder. **Sort** by time of deletion (newest first is the
  start), by name, or by size.
- **Select** one, many, or all that are shown. A count says how many are chosen and their size.
- **Restore** puts each chosen file back where it was, with the content it had when it was deleted.
  It adds a new version, so the delete stays in the history and can be seen.
- **When the place is taken** by another file, the file comes back beside it under another name.
  Nothing is written over. The result names each such file and its new name.
- The result of a restore of many says how many came back, how many came back under another name,
  and how many did not, each with its reason. It is never rounded up.
- A file whose content is no longer kept cannot be restored, and says so in its line.
- Keyboard: Space selects the line that has the focus, Shift with a click or with Space selects a
  range, Enter opens the file's history, `j` and `k` move between lines.

*Why restore asks no question*: it removes nothing and writes over nothing, and it can be undone by
deleting the file again. A question before a harmless action teaches people to click through
questions.

*Why no "delete for ever"*: the server has no action that removes kept content (spec 003).

### Conflicts
The list of conflicts, and for one conflict both texts side by side.

- **Keep the file**: the conflict copy is deleted. **Keep the conflict copy**: its content becomes
  the file's newest version, then the copy is deleted. Both ask first and name what happens. What
  is not kept stays in the history and in Deleted files.
- If either file changed since the page showed it, nothing is removed, and the page says to look
  again.
- **Keeping both needs no button**: both files stay until the owner chooses. The page says so.
  *Why*: the core has no action that ends a conflict while both files stay (request E1).

### History
Find a file, see its versions, look at a version, compare it with the newest, restore it.
An address of a file that is gone shows "not found" with a way back.

### Decisions, Alerts
As before. Words follow the list above.

### Health and backup
The checks the server really makes: sync, disk space (with numbers), secure connection. A check the
server never makes is not listed.

- **Backup**: shown as a button only when the server offers it (spec 003). Until then the panel
  says that the page cannot make a backup, and shows the steps that work today.

### Settings
Appearance, keyboard, sign-in, and what the server is set to. The server's settings are read-only
on the page, and the page says where they are changed.

## What the server tells the page (additions)

| Route | Answer |
|---|---|
| `GET storage` | For each vault: files now, history, deleted files (count and bytes). The disk: free, total, the point where syncing stops, the point where the page warns, and the state `ok`, `low` or `full` |
| `GET deleted?vault=&find=&sort=&after=` | A page of deleted files: file, path, deleted at, device, size, whether it can be restored, and the version a restore names |
| `POST restore-deleted` | Up to 40 files of one vault. One answer per file: restored, restored under another name (with the name), or not restored (with the reason) |
| `POST keep-server`, `POST keep-copy` | One conflict, with the two versions the page showed |
| `GET status` | Also `offers`: the actions this server can do, so the page shows no button for another |
| `POST backup`, `POST export` | Done by the data-safety functions when the server has them (`AdminApiOptions.data`), else 501 |

Every change goes through the write lane of the core, as an owner action or a change from the page.
Nothing is written beside the running server.

## Requests to other packages

- **E1** `server-core`: an owner action that ends a conflict while both files stay.
- **E2** `server-core` and `server-app`: open a vault while the machine runs, and keep the list of vaults in the store.
- **D1** data safety (spec 003): give `backupNow` and `exportVault` to the admin API (`AdminApiOptions.data`), and tell the time and place of the newest backup.
- **D2** data safety: a history window, so that "free up space" can exist.
