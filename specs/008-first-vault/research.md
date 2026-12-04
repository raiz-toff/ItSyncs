# First sync between two non-empty sides: how others do it

All pages below were read on 2026-12-03 unless marked "not opened".
Scope: a device with an existing vault/folder connects to a remote or peer that already has files.

---

## 1. Obsidian Sync

**Docs**
- Setup: https://obsidian.md/help/sync/setup
  - "If the vault on your device already contains some notes (not recommended), you'll be warned that those notes will be merged before proceeding." "Conflicts will be resolved through Sync's conflict resolution."
  - So: one warning, then merge. No preview, no dry run, no check that the two vaults look unrelated.
- Troubleshoot / conflicts: https://obsidian.md/help/sync/troubleshoot
  - Markdown: merged with diff-match-patch. Other files (incl. canvas): "The most recently modified version replaces earlier versions." Settings JSON: local keys applied on top of remote.
  - Option "Create conflict file" instead of auto-merge; per-device setting. Name: `note (Conflicted copy <device> <YYYYMMDDHHMM>).md`; the conflict file holds the local version, the original keeps the remote.
  - If a note is created locally and a remote copy arrives within a couple of minutes, "Sync will keep the remote version without merging the two" (recover via File recovery).
- Undo: https://obsidian.md/help/sync/version-history
  - Note versions kept 1 month (Standard) / 12 months (Plus); attachments 2 weeks. Deleted files view with bulk restore. No "undo whole sync" button.

**Same content, different mtime:** not documented.
**Small differences:** auto-merge for Markdown (can duplicate text), last-writer-wins for others, or conflict file if enabled.

**Complaints**
- "Sync on iPhone overwrites newer data", 2024-07-12, device unused for 5 days pushed old state, others lost 5 days of work: https://forum.obsidian.md/t/obsidian-sync-on-iphone-overwrites-newer-data-causing-data-loss/85214
- "Robust Sync Conflict Resolution", 2024-12-21, merge overwrote newer text with old or duplicated old+new; team answer: "Prioritizing newer changes is not always the right choice", rely on history: https://forum.obsidian.md/t/robust-sync-conflict-resolution/93544
- "Sync intermittently merging files from myself, loses data", 2025-03-02: https://forum.obsidian.md/t/sync-intermittently-merging-files-from-myself-loses-data/97564
- "Are my files safe ... when resuming sync", 2025-10-29, devices offline 8-10 months; community advice: do not reconnect the old folder, make a fresh empty vault and pull: https://forum.obsidian.md/t/are-my-files-safe-with-obsidian-sync-best-practices-when-resuming-sync/107416
- "Conflict file generated but user has not independently modified", 2025-11-15, false conflicts with older content, suspected mtime issues: https://forum.obsidian.md/t/obsidian-sync-conflict-file-generated-but-user-has-not-independently-modified-on-multiple-devices/108029
- "Syncing issues; created duplicate set of notes", 2021-09-30, Sync + Dropbox on the same vault gave duplicates: https://forum.obsidian.md/t/syncing-issues-created-duplicate-set-of-notes-in-my-file-explorer/24991
- Slow/stuck: "iOS ... stuck, Detecting changes", 2023-11-28, 12.1K notes stalled for 3 days: https://forum.obsidian.md/t/ios-17-1-1-obsidiansync-stuck-message-detecting-changes/72060
- Not opened: "Obsidian Sync incorrectly duplicates sections of files" https://forum.obsidian.md/t/obsidian-sync-incorrectly-duplicates-sections-of-files/94732

---

## 2. Self-hosted LiveSync (vrtmrz/obsidian-livesync)

**Docs**
- Settings / onboarding: https://github.com/vrtmrz/obsidian-livesync/blob/main/docs/settings.md
  - Setup URI asks the user to pick one: "Initialise or overwrite the remote" (remote data overwritten), "Join this device" (Fetch remote onto this device), "Apply settings only (advanced)".
  - "Choose the new-device path when this device owns the files ... Choose the existing-device path when it should receive an established remote state." Rebuild/Fetch runs before the normal start-up scan.
- Quick setup: https://github.com/vrtmrz/obsidian-livesync/blob/main/docs/quick_setup.md
  - "Overwrite all with remote files" is meant for an empty vault; for a vault with local work, "stop and choose the appropriate strategy". For extra local files, the safe choice is "Keep local files even if not on remote". Back up and turn off other sync tools first.
- Troubleshooting: https://github.com/vrtmrz/obsidian-livesync/blob/main/docs/troubleshooting.md
  - Rebuild ("Overwrite Server Data with This Device's Files") "is also destructive and may discard changes which exist only on another device". Fetch and Rebuild flags are "potentially destructive"; pick the authoritative copy first.
  - Known symptom: "An unchanged file appears as a conflict after restart" when it "could not prove that the Vault file was unchanged".
- Conflict spec: https://github.com/vrtmrz/obsidian-livesync/blob/main/docs/specs_conflict_resolution.md
  - Two devices create the same path independently: identical bytes -> one duplicate is dropped silently; different bytes -> no common base, so "leaves the two versions for manual selection"; it does not guess or concatenate.
  - "File bytes, rather than path, size, modification time, or revision generation, determine whether content is known."
  - Shared base + non-overlapping edits -> three-way merge; otherwise asks. Binary conflicts currently pick newer mtime.
  - Optional (beta) "Always overwrite with a newer file"; command "Resolve All conflicted files by the newer one" (destructive).

**Same content, different mtime:** content (hash) decides; identical bytes collapse, no conflict. Start-up may skip the content check if mtime+size match.
**Small differences:** three-way merge only with a known shared base; else a manual dialog.
**Undo:** no undo button; revision history in the database and conflict inspector; recovery is "back up, pick the authoritative vault, Rebuild, Fetch others".

**Complaints**
- #994 "Auto-Conflict causes lost data", 2026-07-04, phone thinks it changed an untouched file, desktop additions lost: https://github.com/vrtmrz/obsidian-livesync/issues/994
- #764 "File conflict happens every time, after editing same file on both device", 2025-12-04, user expected auto-merge: https://github.com/vrtmrz/obsidian-livesync/issues/764
- #575 "Deleted or Moved images re-appearing after sync", 2025-01-24: https://github.com/vrtmrz/obsidian-livesync/issues/575
- #1338 "Remote deletions are recorded ... but the files stay in the Vault", 2026-11-09, ~1000 files; only full Fetch cleaned it: https://github.com/vrtmrz/obsidian-livesync/issues/1338
- #1304 CLI `fetch --force` without `--write-settings` re-registered every file; local files deleted (181 -> 54), 2026-10-31: https://github.com/vrtmrz/obsidian-livesync/issues/1304
- #497 "just 21 files out of 869 fetched" on new device, 2024-09-20; #502 "No files being downloaded on additional devices", 2024-09-27: https://github.com/vrtmrz/obsidian-livesync/issues/497 , https://github.com/vrtmrz/obsidian-livesync/issues/502
- #1241 feature request "Optional editing lock during initial sync", 2026-10-11, user edits stale notes while first sync still applies: https://github.com/vrtmrz/obsidian-livesync/issues/1241

---

## 3. Remotely Save (remotely-save/remotely-save)

**Docs**
- README: https://github.com/remotely-save/remotely-save/blob/master/README.md
  - "ALWAYS, ALWAYS, backup your vault before using this plugin." "Be patient while syncing. Especially in the first-time sync."
  - Free version: on conflict the user picks a policy "keep newer version or larger version". PRO "Smart Conflict": merge small Markdown, duplicate large Markdown and non-Markdown.
- Algorithm v3: https://github.com/remotely-save/remotely-save/blob/master/docs/sync_algorithm/v3/design.md and .../v3/intro.md
  - Inputs: local files, remote files, local previous sync history. On first sync there is no history, so a file on both sides is "local created / remote created" = conflict.
  - Sync direction setting: bidirectional, incremental push only, incremental pull only, and push/pull "and delete" variants.
  - "sync protection: warning based on the threshold"; "keep both and rename" and "show warning" are listed as not done.
- Code (read): https://github.com/remotely-save/remotely-save/blob/master/pro/src/sync.ts
  - "Identical" means same mtime and same size. No content hash.
  - Created on both sides, policy keep_newer: the side with newer mtime wins and overwrites the other (decisions "conflict_created_then_keep_local/remote"). keep_larger: larger wins.
  - Abort if changed+deleted files >= a set percentage of all files (protectModifyPercentage).
- Sync plans: https://github.com/remotely-save/remotely-save/blob/master/docs/how_to_debug/export_sync_plans.md - each run builds a plan of every operation; can be exported after the fact (debug only, not a preview).

**Same content, different mtime:** treated as a conflict and the newer one is re-copied over the older one (wasted transfers; no data loss, but mtime noise).
**Small differences:** free = whole-file last-writer-wins or larger-wins; PRO = merge for small Markdown.
**Undo:** none built in; README says keep backups.

**Complaints**
- #960 "Initial sync method should not be bidirectional or plugin should remember that the initial sync was only partially completed", 2025-01-25: first sync stopped at ~20% (rate limit); next run treated the rest as deleted and removed ~80% of local files after the user raised the protection threshold: https://github.com/remotely-save/remotely-save/issues/960
- #432 "Data Loss When Second Device Syncs", 2024-01-10, PC pushed an older copy over phone edits: https://github.com/remotely-save/remotely-save/issues/432
- #376 content "overwritten by the unchanged content on the original phone", 2023-10-12: https://github.com/remotely-save/remotely-save/issues/376
- #985 "Deleted files come back", 2025-02-11: https://github.com/remotely-save/remotely-save/issues/985
- #1074 "dup.dup.dup multiplying files", 2025-07-07, duplicates of identical files (same md5): https://github.com/remotely-save/remotely-save/issues/1074 ; also #1144 "Notes being duplicated", 2026-02-04: https://github.com/remotely-save/remotely-save/issues/1144
- #1159 "Every file overwritten on every sync, over 33 million PUT requests for 31 static markdown files", 2026-04-02, cost the user $163: https://github.com/remotely-save/remotely-save/issues/1159

---

## 4. Syncthing

**Docs**
- Syncing: https://docs.syncthing.net/users/syncing.html
  - Conflict only when modified on two devices "and the content actually differs". Loser renamed `<name>.sync-conflict-<date>-<time>-<modifiedBy>.<ext>`; "The file with the older modification time will be marked as the conflicting file". Tie -> device ID decides. Modify vs delete: if delete wins, the modified file becomes a conflict copy. Conflict copies sync to all devices.
- Folder types: https://docs.syncthing.net/users/foldertypes.html
  - Send Only: red "Override Changes" forces this device's state on all; files missing here get deleted elsewhere.
  - Receive Only: red "Revert Local Changes": added files deleted, changed files re-synced from the cluster.
- FAQ: https://docs.syncthing.net/users/faq.html
  - Pre-copying data: "existing files will not be transferred" but "This may still take a while initially, be patient". First start hashes all files (SHA-256), CPU heavy.
  - No explicit warning in docs about adding a folder that already has data on both sides. Merging is the default (forum: "Merging the files from several devices is in fact the default behavior", https://forum.syncthing.net/t/syncing-two-already-filled-folders/21161, 2023-11-27). The GUI only warns about nested folder paths.
- Versioning: https://docs.syncthing.net/users/versioning.html - off by default; protects only against changes coming from other devices.

**Same content, different mtime:** on first meet every shared file is a "conflict", but identical content or metadata-only differences resolve with no conflict copy and "newer mtime wins"; no re-download (devs, https://forum.syncthing.net/t/start-sync-with-offline-files/13697, 2019-08-29).
**Small differences:** no merge; whole-file, older one becomes a conflict copy.
**Undo:** none, unless versioning was turned on before.

**Complaints**
- "Sync conflicts on identical files in new folder sync", 2023-08-29: pre-seeded with rsync, many identical large files became conflicts (block-size difference); dev: best not to pre-seed: https://forum.syncthing.net/t/sync-conflicts-on-identical-files-in-new-folder-sync/20739
- "Sync conflicts appear out of nowhere", 2024-11-09, hashes checked before, conflicts anyway: https://forum.syncthing.net/t/sync-conflicts-appear-out-of-nowhere/23165
- "Syncthing deleted many files after folder sync with older version", 2024-04-20: phone unused for months (set Send Only) replaced desktop folder; lost a 5-hour paper; no versioning, no way back: https://forum.syncthing.net/t/syncthing-deleted-many-files-after-folder-sync-with-older-version-how-to-restore/21981
- "One folder keeps getting reverted to a really old state", 2024-10-21; dev suspects a send-only device used "override changes": https://forum.syncthing.net/t/one-folder-keeps-getting-reverted-to-a-really-old-state/23005
- "Syncthing Constantly Reinstating Old Deleted Files", 2022-02-11 (cause: a second sync tool): https://forum.syncthing.net/t/syncthing-constantly-reinstating-old-deleted-files/18026

---

## 5. Dropbox

**Docs**
- Conflicted copy: https://help.dropbox.com/organize/conflicted-copy
  - Created on simultaneous/offline edits. Name gets editor's name, "conflicted copy" and date. "The last version saved will always appear as the conflicted copy." Advice: "compare both versions and merge them manually." Nothing on identical content.
- Selective sync conflict: https://help.dropbox.com/sync/selective-sync-conflict - suffix "selective sync conflict" when two different folders have the same name in the same place (usually after unsync + local recreate).
- Reinstall: https://help.dropbox.com/installs/advanced-reinstall - you may point setup at the old folder; "Changes made to files in your Dropbox account while it was offline" can give conflicted copies; "it may take some time for your files to sync". Does not say how existing local files are matched.
- Undo: https://help.dropbox.com/delete-restore/rewind - Rewind "lets you undo many changes at once" within version history (paid plans, not on mobile). Can undo a Rewind.

**Same content, different mtime:** not documented.
**Small differences:** no merge; whole-file conflicted copy.

**Complaints** (community.dropbox.com; old dropboxforum.com links redirect there)
- "Selective sync conflict mess", 2018-09-27: after OS reinstall, "duplicate and triplicate folders" overnight; mod: no way to merge, check by hand; later reply: "conflict folders of conflict folders": https://community.dropbox.com/discussions/101001014/selective-sync-conflict-mess/299595
- "Restoring to a new drive ... thousands of selective sync errors", 2025-11-29, 0.75 TB; mod: "there's not an automated way to handle them": https://community.dropbox.com/discussions/101001014/restoring-to-a-new-drive-after-failure-w-thousands-of-selective-sync-errors-on-m/852095
- "Problem of merging in reinstall", 2025-05-16: new laptop, cannot merge old folder, app renames it "Dropbox (Old)" and re-downloads ~2 TB over 3 days: https://community.dropbox.com/discussions/101001019/problem-of-merging-in-reinstall/834184
- "How to merge two Dropbox folders I inadvertently created", 2023-01-31: two folders after a move; "It didn't prompt me to merge folders ... having to do it manually": https://community.dropbox.com/discussions/101001016/how-to-merge-two-dropbox-folders-i-inadvertently-created/655422
- Not opened (body did not load): "Deleted files keep reappearing" https://www.dropboxforum.com/discussions/101001013/deleted-files-keep-reappearing/259067 ; "deleted folder re-appeared after a couple of years" https://www.dropboxforum.com/discussions/101001013/deleted-folder-re-appeared-after-a-couple-of-years/202656

---

## 6. Nextcloud desktop (brief)
- https://docs.nextcloud.com/server/latest/user_manual/en/desktop/conflicts.html - conflict when a file changed locally and on the server between runs; local copy kept as `name (conflicted copy 2018-04-10 093612).txt`, server version downloaded. Page says nothing about first sync of a non-empty folder or identical content.

---

## Summary table

| Product | Non-empty first meet | Warns unrelated? | Preview | Same bytes, diff mtime | Small diffs | Undo |
|---|---|---|---|---|---|---|
| Obsidian Sync | warn, then merge | no | no | not documented | auto-merge MD / newest wins / opt. conflict file | per-file history, deleted-files restore |
| LiveSync | user picks overwrite remote / fetch / settings only | no (relies on user choice) | no | collapse, no conflict | 3-way merge if shared base, else ask | none; rebuild from chosen vault |
| Remotely Save | conflict per file, newer or larger wins | no | no (plans exported after) | conflict, newer re-copied | whole-file newer/larger wins | none |
| Syncthing | merge by default | no | no | resolved quietly, newer mtime | older becomes .sync-conflict copy | only if versioning on |
| Dropbox | merge if pointed at old folder, else "Dropbox (Old)" | no | no | not documented | conflicted copy | Rewind (paid) |

---

## Lessons for our design

- Treat "both sides non-empty and no shared history" as its own mode. Detect it and stop before any write.
- Compare by content hash, not mtime+size. Same bytes = already in sync, just record it; never conflict, never re-upload (Remotely Save #1074, #1159 show the cost).
- Show a preview/dry run of the first sync: counts of only-local, only-remote, identical, different. Let the user confirm. None of the five offer this.
- Warn when the two sides look like different vaults (low overlap of paths/hashes). Nobody does this today.
- Offer clear direction choices like LiveSync (use local / use remote / merge), but default to the safe merge that never deletes or overwrites.
- On first sync, never propagate deletions: a file missing on one side is "new on the other", not "deleted" (Remotely Save #960).
- Persist progress so an interrupted first sync resumes as a first sync, not as a normal sync with history.
- For differing files with no common base, keep both (conflict copy with clear name), do not pick by mtime; mtime is unreliable across devices and clocks.
- Protect against the stale device: a device away for a long time should not push old state over newer work (Obsidian 85214, Syncthing 21981). Ask before applying large overwrites.
- Add a mass-change guard (like Remotely Save's percentage abort) that shows the list rather than just failing, and does not need the user to raise a threshold to 100%.
- Make undo of the first sync one action: snapshot or keep replaced/deleted files for a while, restore all at once (Dropbox Rewind idea, but free and local).
- Keep conflict copies few and findable: one list/report, no "conflict of conflict" folders; show progress for large vaults and lock or warn on editing until the first sync is applied (LiveSync #1241).
