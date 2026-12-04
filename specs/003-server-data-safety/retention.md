# Retention and a full disk: design

Status: **design only. Nothing here is built.** The server still keeps everything (`KeepEverything` in `server-app/src/standins.ts`). This is section 6 of `spec.md`. It ends with the questions the owner must decide before anyone builds it, because several of them change the engine.

## 1. The problem

Today nothing is ever removed, so the disk only grows. A note edited every day for a year has hundreds of versions. A 200 MB video that was replaced once is kept twice, for ever. On a small machine the disk fills, the disk guard stops new content (below 5 % or 1 GiB free), and devices wait with "the server is full". Nothing is lost then, but nothing syncs either, and the owner has no button that frees space.

The opposite danger is worse: a retention feature that removes something a person still needed. So the rule of this design is: **removal is always the owner's own, stated choice, it is shown before it happens, and a list of things is never removed whatever the setting.**

## 2. What others do, and where they are weak

| Product | What is kept | Weak point |
|---|---|---|
| Obsidian Sync | Versions for 1 month or 12 months, fixed by the price plan. Attachments for a shorter time. Deleted files are in the same history | The user cannot choose. History counts toward the vault's size, which surprises people (source: gap list, section 3) |
| Syncthing | Off by default. Per folder: a trash can with a number of days, "simple" (last N versions), or "staggered" (many recent versions, fewer old ones, up to a maximum age) | Versions exist only on the device that received the change, so which device has which version is luck. No view of history: the user digs in a hidden folder. (From memory, not read again for this document) |
| Nextcloud | Thinned automatically: many versions of the last day, one a day for a month, one a week after that | Removes versions by itself when the user's space is short, without asking. People find their history gone. (From memory, not read again) |
| Dropbox | 30 days, or 180 on the business plans | Fixed by the price plan. (From memory, not read again) |
| Git (Obsidian Git) | Everything, for ever | The repository only grows. Removing history needs commands most people cannot run |
| Self-hosted LiveSync | Old revisions in CouchDB until a "compaction" or "rebuild" | The database bloats, and cleaning it is a manual, frightening step that every device must then follow (source: gap list and `docs/USER-PAIN-ANALYSIS.md`) |

What nobody does well, and we can:

1. **Say what a setting will cost before it is applied.** "With 90 days you free 700 MB. 1,240 old versions of 310 files go. No file loses its newest version."
2. **Two numbers for size**: the notes, and the history. Never one number that mixes them.
3. **Never remove by itself because space is short.** A full disk stops new content and tells the owner. It never eats history silently.
4. **A deleted file is not just old history.** It gets its own, longer time, and a warning before that time ends.
5. **Offer a backup first**, with one button, on the same screen.

## 3. What is kept, and for how long

One setting per vault, with these choices: **for ever** (as today), **1 year**, **90 days**, **30 days**, or a number of days the owner types (not less than 7).

"Kept for 90 days" means: every version that was the current one at any moment in the last 90 days can still be opened. Older versions may be removed.

### Never removed, whatever the setting

1. The current version of every file that exists.
2. Every conflict copy that exists (it is a file).
3. The last content of a deleted file, until its own time has passed (see below).
4. A delete that waits for the owner (a held delete) and the content it would delete.
5. Everything an undo point of a whole-vault restore needs, until the owner deletes that undo point (FR-129).
6. Content that an open finding names, or that a change still waiting for the plain files needs.
7. Content pinned for a device (FR-138, FR-069), for at least one further window.
8. The record of every version: its time, path, size and hash stay in the history, marked "content no longer kept". Only bytes are removed.
9. Anything, while a backup or an export is running (built: `holdContent`).

Points 1, 2 and 4 to 7 are already what the store's `isProtected` checks. Point 9 is built. Points 3 and 8 need decisions (questions 2 and 6).

### Deleted files

A deleted file's last content is kept for the vault's history time **or 30 days, whichever is longer**. "For ever" stays for ever. The admin page lists deleted files with the day their content will go, and the weekly summary to the owner (when notices exist) names files whose last content goes within 7 days.

### Thinning

Not in the first version. One window is simple to explain and to check. Thinning ("one version a day after the first week") saves the most space for notes edited all day, and is the natural second step (question 3).

## 4. How the owner sets it

On the admin page, per vault, a card "History and space":

- two numbers: "Notes: 310 MB" and "History: 1.2 GB (4,870 older versions, 12 deleted files)", and the free space of the disk;
- the choice list of section 3;
- when another choice is picked, before anything is saved: what it frees, how many versions of how many files go, the oldest day that will remain, and the sentence "No file loses its newest version";
- a button "Back up first", which calls `backupNow`, and only then "Apply";
- after it ran: what was freed, and when it runs next (once a day).

On the command line the same: `itsyncs retention --vault notes --keep 90d --dry-run`, then without `--dry-run`.

Making the time **longer** is always allowed and takes effect at once. It cannot bring back what was removed, and the page says so.

## 5. How it runs

1. Once a day, and at "Apply", for each vault with a window: find the journal position of "now minus the window" (`JournalReads.seqAt`), by the server's own clock.
2. Raise the retention floor to it (`RetentionSteps.setFloor`). It never goes back.
3. Remove superseded edit entries (`compact`), position records (`prunePositionsBelow`), and then each content no rule protects (`releaseContent`). Each is one small transaction; the record goes before the file, so a crash leaves at most a file nothing names, never a record of a content that is gone.
4. Do a bounded amount per run and yield to devices between steps, as the backup does.
5. Record what was removed (count, bytes, floor before and after) for the owner's activity list.

### Guard against a wrong clock

Retention is the one feature where the server's clock can destroy data: a machine that starts with its clock years ahead would see all history as old. So:

- Retention does not run when "now" is earlier than the newest change in the journal (the clock went back).
- The floor moves by at most the time the server has really been running since the last run, measured by a clock that cannot jump, plus one day. A clock that jumps ahead a year moves the floor a day at a time, and an alert tells the owner at once.

### A full disk

Unchanged in principle: the disk guard stops new content and devices keep their changes and wait. New:

- the alert names the three things that can free space, with their sizes: history, safety copies in `before-update/`, and folders `replaced-<time>/` left by a restore;
- a quota per vault can be set (the store has `setQuota`); reaching it alerts the owner and stops new content for that vault only. It never removes anything (FR-129 already demands this for undo points; this design demands it for everything).

## 6. What it means for devices

- A device that was away longer than the window gets `cursor-expired` and does a cold-start reconcile with no deletes (FR-056). Its own unsent edits are kept ("keep both"). But deletes made elsewhere while it was away are **not** replayed on it, so files deleted long ago can come back from that device as new files (SP-150). The longer the window, the rarer this is. This is the main reason the shortest allowed window is not shorter than a week, and why the default matters (question 1).
- The page must show, per device, "this device was last seen 80 days ago; with a window of 30 days it will have to compare everything when it returns". The flag exists already (FR-106, "beyond retention").

## 7. Questions for the owner

Each of these must be decided before building. Those marked **engine** need a change in `server-core`, `protocol` or the simulation, not only in the store.

1. **The default for a new vault.** Keep for ever (today; safest; the disk fills), or 1 year (what the best competitor sells as its top plan)? Recommended: for ever, with the size card always visible and a notice at 80 % of the disk.
2. **Deleted files (engine).** Today the last content of a deleted file is protected for ever, because the delete is the file's newest version and carries that content's hash. Should a deleted file's content go after "window or 30 days, whichever is longer", as section 3 proposes? That changes what INV-2 allows retention to remove, so the simulation's lawful-removal rule must change with it.
3. **Thinning inside the window (engine).** Should old versions be thinned (one a day after a week, one a week after a month)? Today every version at or above the floor is protected as a whole, because a device at or above the floor may name any of them as its base. Thinning needs either a second kind of floor ("content may be gone, the record stays") or a rule for a device whose base content was thinned (the store already answers "content gone" for a missing blob; FR-069 covers the reconcile case).
4. **A minimum number of versions per file (engine, small).** "Always keep the last 5 versions of a file, however old." Easy for people to trust. `isProtected` has no such rule today.
5. **Should the floor wait for devices?** HANDOFF F11 says "cursor-aware compaction". Option A: the floor never passes the cursor of a device seen in the last N days, so an active device is never forced into a cold start. Option B: the window is the window. A is kinder and means one forgotten tablet can hold history for N days. Recommended: A, with N = the window.
6. **Is the record of a version kept for ever?** Section 3 point 8 keeps time, path, size and hash of every version after its bytes are gone. That keeps the history list honest, and it means file names of deleted notes stay in the database. Should "forget this file completely" exist as a separate, explicit owner action (a privacy wish)? (**engine**: an entry removed from the journal changes the history checks.)
7. **Pins (engine, small).** FR-138 and FR-069 keep pinned content "for at least one further retention window". The `pins` table has no time, and nothing unpins. Who releases a pin, and when?
8. **Operation records and results.** FR-024 lets operation records go below the floor. Should the first version remove them, or leave them (they are small)?
9. **Undo points.** They never expire (FR-129) and can hold a lot. Should the size card show "held by undo points: 400 MB" with a delete button for each? Recommended: yes.
10. **Quota reached.** Confirm: reaching a quota or a full disk never removes history by itself, and only stops new content. (This design says so; Nextcloud does the opposite.)
11. **The clock guard of section 5.** Accept "the floor moves at most by real running time plus a day"? It makes the first run after a long shutdown slow to catch up, on purpose.
12. **Evidence of what was removed.** Is a count per run enough, or should every removed version be listed for the owner (a long list)?
13. **What a restore of an old backup means for retention.** After a restore the journal is older than "now minus the window" would suggest. The first run after a confirmed restore should wait one full window before it removes anything. Agree?
