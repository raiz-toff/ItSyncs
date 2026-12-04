# Start from an existing vault

**Packages**: `server-app/src/first-vault/`, `ui-admin/src/first-vault*`, `admin-web/src/screens/first-vault*`, tests · **Written**: 2026-12-03 · **Fits with**: `specs/005-plugin-safety` part 3 (the plugin's first-sync preview)

Almost every new user already has a vault, often on two or three devices that are not quite the same. This spec is the first hour: putting a vault on the server, adding the next devices, seeing what will happen before it happens, and taking it back when it was a mistake.

## 1. What the engine does today (measured)

Test: `packages/plugin-host-e2e/test/first-vault.test.ts` (real host, real engine, real server core; numbers for 5,000 notes, fake clock with 5 ms each way).

| Case | Today | Loss / double / false conflict | Time |
|---|---|---|---|
| (a) 5,000 notes, empty server | Every note sent. 4 requests per note. No question asked. | None | 201 s |
| (b) next device, nearly the same notes | Equal notes bound by hash, nothing sent. 10 new sent, 10 missing downloaded. | None | 2 s |
| (c) another vault by mistake | No warning. Both vaults mixed on every device. Same paths: the newcomer's text becomes a conflict copy. No undo (`restore-vault` keeps files that were not there before). | Nothing lost; vaults mixed | 71 s |
| (d) empty device, full server | Everything downloaded, nothing sent. | None | 56 s |
| (e) equal content, other times | Bound by hash. Times never matter. | None | 1 s / 500 |
| (f) 30 notes differ a little | 30 conflict copies, even where the newcomer only added a line. The first device's text keeps the name. | 30 copies a person sees as needless | 2 s |

**Verdict.** The engine is already safe: equal content never conflicts, a missing file is never read as a delete, nothing is ever deleted or moved in a first sync (FR-066 to FR-073, Table K). What is missing is around it: a preview, a wrong-vault guard, an undo, a merge where it is safe, speed, and the owner's view.

## 2. What others do (sources in `research.md`, read 2026-12-03)

- **Obsidian Sync**: one warning ("notes will be merged"), then merges. No preview, no check that the vaults belong together. Users: an old phone overwrote five days of work ([forum 85214](https://forum.obsidian.md/t/obsidian-sync-on-iphone-overwrites-newer-data-causing-data-loss/85214)); merges that duplicate text ([93544](https://forum.obsidian.md/t/robust-sync-conflict-resolution/93544)).
- **Self-hosted LiveSync**: the person must choose "overwrite the server" or "fetch from the server", both called destructive in its own docs ([troubleshooting](https://github.com/vrtmrz/obsidian-livesync/blob/main/docs/troubleshooting.md)). Equal bytes collapse, different bytes ask. Users: files deleted after a setup mistake, 181 to 54 ([#1304](https://github.com/vrtmrz/obsidian-livesync/issues/1304)); wish for an edit lock during the first sync ([#1241](https://github.com/vrtmrz/obsidian-livesync/issues/1241)).
- **Remotely Save**: "same" means same time and size, never content; every common file is a conflict, newer or larger wins. Users: an interrupted first sync later read as deletes, 80 % of files gone ([#960](https://github.com/remotely-save/remotely-save/issues/960)); 33 million uploads of 31 unchanged notes ([#1159](https://github.com/remotely-save/remotely-save/issues/1159)).
- **Syncthing**: merges by default; equal content quiet; different content: the older becomes `.sync-conflict-…`. History off by default, so no undo ([forum 21981](https://forum.syncthing.net/t/syncthing-deleted-many-files-after-folder-sync-with-older-version-how-to-restore/21981)).
- **Dropbox**: "conflicted copy", no merge; "selective sync conflict" folders by the thousand after a reinstall, no bulk fix ([community 852095](https://community.dropbox.com/discussions/101001014/restoring-to-a-new-drive-after-failure-w-thousands-of-selective-sync-errors-on-m/852095)). Undo of many changes (Rewind) only on paid plans.

**Nobody shows a dry run, nobody warns about a wrong vault, nobody undoes a first sync in one step.** We do all three, and we keep what others do well: compare by content (LiveSync, Syncthing), never delete in a first sync, keep both when unsure.

## 3. Rules

- **R1** Nothing changes, on the device or the server, before the person confirms the first sync on that device (005 S14).
- **R2** Equal content is never a conflict and is never sent again, whatever the times say.
- **R3** Nothing is deleted or moved in a first sync, on either side.
- **R4** Different content becomes a merge only where no line of either side can be lost (section 6). Otherwise both are kept, visibly, with a name a person can read.
- **R5** The person sees, in plain numbers and in a list that opens, what will be sent, downloaded, merged and kept twice, before anything happens.
- **R6** A wrong vault is caught before the start (plugin) and can be taken back after (owner), in one step, without touching the device's own files.
- **R7** The owner sees a first sync while it runs.

## 4. The steps a person sees

**First device: "I have a vault on this computer, put it on my server."**
1. Admin page, first start (exists). Last step: "Add your first device", QR code and link (exists).
2. In Obsidian, the plugin connects (exists), then shows **Before the first sync** (005 S10): "The server's vault *Notes* is empty. This vault holds 5,000 files (120 MB). They are all sent to the server. Nothing on this device changes." A tick "Yes, send this vault to the server" (005 S12c). Button **Start first sync**.
3. While it runs: status "First sync: 1,234 of 5,000 sent". Editing is allowed (the engine re-offers a note changed meanwhile, FR-071). On the admin page, Overview and Devices show the card of section 8.
4. At the end, one notice: "Your vault is on the server: 5,000 files. Add your next device." with a button that opens the admin page's Add device.

**Each next device: "This device already has (some of) the notes."**
1. Connect, then **Before the first sync** with the four groups (005 S10), each with **See the list**:
   - The same in both places: 4,970. Left as they are. *(Nothing is sent: compared by content.)*
   - Only on this device: 10. Sent to the server.
   - Only on the server: 10. Downloaded here.
   - Different in both places: 30. Of these, 26 **are merged** (one side only added text; nothing of either is lost) and 4 are **kept as two copies**: "the server's version keeps the name, this device's version is kept beside it as *Plan (conflict copy, Laptop).md*".
   - "Nothing is deleted on this device or on the server."
2. A warning with a tick only where 005 S12 says (wrong vault, empty side). Otherwise **Start first sync** works at once: a person with a normal second device is not slowed down.
3. At the end: "First sync done. 10 sent, 10 downloaded, 26 merged, 4 kept as two copies." **See the conflict copies** opens the existing conflict list.

## 5. The dry run (the plugin's preview, 005 part 3, plus what this spec adds)

- Server side: `POST /device/files` (`server-app/src/device-api.ts`): every live file's path, content hash and size, page by page by path (`next` is the last path of the page). Read-only: the device's counter, lineage and cursor are not touched. This branch built the route a second time, at one journal position and with `total`; at the merge into the prototype the prototype's route was kept, because its answer is exactly the plugin's and a page costs only what it holds. A walk is therefore not of one position: a file changed during the walk may be seen as it is after the change.
- Device side (005, exists in b22): Obsidian's file list; files with the same path compared by size, then SHA-256.
- **Added by this spec** (requests P2 and P3): the groups keep their paths, and **See the list** opens them (search box, sorted by folder, 200 at a time); "different" is split into "merged" and "kept as two copies" by the same test the server will apply (section 6), so the numbers are a promise, not a guess; a file changed between the preview and the start is simply taken by the engine as it is then (the engine re-reads every file), and the end summary gives the real numbers.

## 6. Merge where safe, copies otherwise

Two sides of a first sync have no common base, so a three-way merge cannot run. One case is still safe: **one side contains the other**. For Markdown and plain text, if every line of version X appears in version Y in the same order, Y holds all of X plus additions. Then:
- offered content contains the server's → the offer is an **edit** of the file: the server's text stays in history, the person is told "merged" with "See what was merged" (exists);
- the server's content contains the offered → the device **takes the server's version** (nothing of its own is lost: it is all inside), its own stays in history as a version of the file;
- anything else → conflict copy, as today, with a readable name (`sync-rules`, Table H row 2).
This is engine work: request E1 (new row of Table K). Front matter, tables and fences follow the merge checks that exist (`sync-rules/src/merge.ts`). Canvas, JSON and binary files never merge.

## 7. Wrong vault, and undo

**Before (plugin, 005 S12, exists in b22):** both sides hold 20 or more files and fewer than 1 in 10 share a path → "These look like two different vaults", the safe button has the focus, start needs a tick. This spec adds (P4): count shared *content* as well as shared paths (a renamed folder is still the same vault), and offer the right way out: "Connect this device to another vault" (needs "create vault", GAP item 12).

**After (owner, admin page):** **Undo this device's first sync.** One action, shown on the device's first-sync card (section 8) for 7 days after it ends:
1. Shows the list first (dry run): files this device added and nobody changed since (they will be removed from the server, to the recycle bin, restorable), files it added that someone changed since (kept, listed), conflict copies it made (removed; the originals are untouched).
2. On confirm: the device is disconnected first, so **its own files stay on it untouched**; then the listed files are removed from the server as one batch, restorable from the recycle bin, and other devices move them to their trash.
3. Why not `restore-vault`: a restore keeps every file that was not there at the restore position (vault-restore.ts, `notLiveAtRestorePosition`), so it cannot take a first sync back; and it would also turn back other devices' edits made since. Request E4.
The read-only half (the list) is built here (section 9). The action is the engine's (E4): an owner's own delete, shown in full before it runs, so it does not wait for the delete guard; it is one entry in the journal and one line in Activity.

## 8. What the admin page shows while the first device uploads

On Overview, above the vault card, and on the device's row in Devices:

> **Laptop is sending its vault** · 1,234 files so far · newest less than a minute ago
> A first sync only adds files. Nothing on the server is changed or removed by it.

- When the device reports its totals (request E5): "1,234 of 5,000" and a bar.
- No activity for 2 minutes while the first sync is open: "Laptop has sent nothing for 3 minutes. It may be closed or offline. Its first sync goes on when it is back." (Not an error.)
- At the end: "**Laptop joined** · 5,000 files added · 20 kept as two copies · [See the list] [Undo this first sync]" for 7 days, then the card goes. Until the server can undo (E4), only [See the list] is shown: no dead button.
- Until the engine records where a first sync ends (E3), "added" counts every file the device created since it paired; the list of section 7 is exact.
- Several devices in their first sync: one line each.

## 9. Built in this branch

- The route `POST /device/files` (R8 of 005) was built here too and dropped at the merge for the prototype's route in `server-app/src/device-api.ts` (section 2). Its tests are kept in `server-app/test/first-vault-files.test.ts`.
- `server-app/src/first-vault/first-syncs.ts`: the owner's read of first syncs: per device, running, quiet or done, files and copies added, first and newest time; and the undo's dry run (what would be removed, what is kept and why). It counts incrementally: a look reads only the journal entries that are new since the last look.
- `server-app/src/first-vault/admin-view.ts`: the two admin reads (`GET first-syncs`, `GET first-sync-list`), ready for the admin API's route table.
- `ui-admin/src/first-vault.ts`: the words and the model of the card of section 8 and of the undo list.
- `admin-web/src/screens/first-vault.tsx`: the cards and the undo list (`FirstSyncCards`, `UndoSheet`), as parts the Overview and Devices screens can place.
- Tests for each, and the six cases of section 1.

## 10. Requests to other packages

**Engine (`device-core`, `server-core`, `protocol`)**
- **E1** Merge where safe in a first sync: a new row of Table K before row 5. Text files (`.md`, `.txt`) only. (a) Every line of the server's current content appears, in order, in the offered content → `committed` as an edit of that file, marked auto-merged. (b) Every line of the offered content appears, in order, in the server's current content → a new outcome, say `contained`: the device takes the server's content and its own content is kept as a history version of the file. Otherwise row 5 as today. Test: case (f) of `first-vault.test.ts` then expects 0 copies for notes that only gained a line.
- **E2** Speed: today 4 requests per new note (offer → `content-missing`, upload-status, upload-chunk, offer again). The `offer` request already takes a list: the device should offer in batches (for example 100 per request) and upload only what the answer names as missing; a small file (64 KiB or less) could travel inside the offer. Target: 5,000 notes in under 200 requests.
- **E3** Record each first sync (cold start) of a device: begin time and head, finish time and sequence, counts by outcome. The admin read then counts exactly the first sync, not every later create.
- **E4** Owner action `undo-first-sync { vault, device }`: refused unless the device is removed; removes, as one journal entry and restorable from the recycle bin, each live file whose every version came from that device's first sync; keeps and lists the others. It is the owner's explicit delete of a list shown in full, so it does not wait for the delete guard. Then `FirstVaultView` gets `canUndo: true` and the button appears.
- **E5** The device's report (`DeviceReport`) tells the first sync's progress: `{ offered, toOffer, downloaded, toDownload }`. The card then shows "1,234 of 5,000" and a bar (the model already takes `progress`).

**Plugin (b22, spec 005)**
- **P1** `DeviceReads.files`: show the count read so far as the progress of the comparison (the kept route has no `total` and no 409 `list-expired`).
- **P2** Keep the paths of each group, and add **See the list** to each group of the dialog (search, sorted by folder).
- **P3** Split "Different in both places" by the test of E1 once it exists: "merged" and "kept as two copies", and say which version keeps the name.
- **P4** Wrong-vault warning: count shared content (same hash at any path) as well as shared paths, so a vault whose folders were renamed is not called a different vault.
- **P5** After the first sync, one notice with the real numbers, and on a newcomer with copies, **See the conflict copies**.

**Admin page (`server-app/src/admin/api.ts`, `admin-web` data client, Overview and Devices screens)**: see the report's wiring list.

## 11. Not in this spec

Uploading a vault through the browser (a zip or a folder) without the plugin. Reason: the plugin path is the same engine with the same proofs and the same preview; a browser upload of 2 GB is slow, cannot resume well, and would need its own merge rules. If testers ask for it, it is a later spec.
