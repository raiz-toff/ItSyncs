# Server data safety

Status: built on branch `build/data-safety`, except section 6, which is a design for the owner to decide.

Real people will keep real notes on this server. This feature makes the data folder safe in four ways:

1. It can be **updated**: a newer server brings an older data folder forward by itself, after a safety copy.
2. It can be **backed up while the server runs**, the backup can be checked, and it can be brought back.
3. A vault can be **exported** as plain files at any time, so nobody is locked in.
4. It has a written plan for **how long history is kept** and what a full disk means. That plan is not built yet.

It closes items 8, 9 and 10 of section 2 of the gap list, and launch blockers 5 and 6. Item 7 (retention) gets its design here.

## 1. Rules that decide everything else

- **R1. Never lose or damage user data.** When the server is not sure, it refuses, changes nothing, and says what to do.
- **R2. A backup that cannot be brought back is worse than none.** Every backup feature has a test that restores it and compares the contents.
- **R3. No new npm dependency.** SQLite's own online backup, Node's file calls and a small tar writer are enough.
- **R4. After that, the smaller change.**
- **R5. Every message says what happened, that nothing was lost, and the exact next step.** No step needs an expert.

## 2. What is in a data folder

| Part | What it is | In a backup? |
|---|---|---|
| `db/obsidockd.sqlite` | The journal: every file, every version, devices, tokens, the server's secret | Yes |
| `db/admin.sqlite` | The admin account, its sessions, names and settings | Yes |
| `evidence/served.sqlite` | What the server last gave to devices, so it notices a journal that went back in time | Yes |
| `blobs/<vault>/sha256/..` | Every content of every version, named by its SHA-256 | Yes |
| `vaults/<vault>/..` | The current notes as plain files | No. A restore writes them again from the journal and the contents |
| `db/paths.sqlite` | An index for the search box | No. The server makes it again |
| `blobs/uploads`, `blobs/.tmp`, `vaults/.obsidockd-tmp` | Unfinished work | No. A device sends an unfinished upload again |
| `before-update/` | Safety copies made before an update changed a database | No |

## 3. Versions and updates of the data folder

- **V1.** Every database carries its own version number (SQLite's `user_version`). Today: journal 4, admin data 2, restore evidence 1. The journal's version is the version of the data folder as a whole: a change to the files outside the databases raises the journal's version too.
- **V2.** When the server starts, it first looks at all databases, and only looks. It holds the folder's lock while it does.
- **V3. Newer data is refused.** If any database was written by a newer server, the server does not start, changes nothing in any database, and says which database, which version it has and which this server knows. The answer is: start the newer server again, or bring back a backup made before the update.
- **V4. Older data is brought forward.** For every database that is older, the server first writes a safety copy into `before-update/<time>/`, checks that the copy opens and holds the old version, and only then changes the database.
- **V5.** Each database is changed step by step (2 to 3, 3 to 4, ...), all steps of one database inside one transaction. Either the database is at the new version with all its records, or it is exactly as before.
- **V6. A stop in the middle is safe.** If the process is killed during the copy or during the change, the next start finds the old version untouched (SQLite rolls the transaction back), makes a new safety copy and does the change again. If two databases need a change and the stop comes between them, the next start changes only the one that is still old.
- **V7.** Safety copies are never removed by the server. Each folder has a `README.txt` that says what it is and that it may be deleted once the update has proven itself.
- **V8.** Data older than the oldest version that can be converted (journal 1, a test version that was never given out) is refused as before.
- **V9.** Updates only go forward. Going back to an older server means bringing back a backup or the safety copy.
- **V10.** A fixture of each released version of the data folder is kept in the tests for ever. A change of a schema adds a step and a fixture, and every older fixture must still open with the same notes.

## 4. Backup, check and restore

### 4.1 Backup

- **B1.** `itsyncs backup` makes a complete backup while the server runs and devices sync. Nobody has to stop anything.
- **B2. Order.** (1) The removal of contents is paused. (2) The restore evidence is copied. (3) The journal is copied, as it is at one moment. (4) The admin data is copied. (5) Every content the copied journal names is copied and its SHA-256 is checked. (6) The list of what the backup holds is written. (7) The backup gets its final name. (8) The removal of contents goes on.
  - A content file is always written and flushed before the journal names it, and nothing removes a content during a backup. So every content the copied journal names is on the disk for step 5. The backup can never hold a journal that points at a content the backup lacks.
  - The evidence is copied before the journal, so it is never ahead of it.
- **B3.** The databases are copied with SQLite's online backup from a read snapshot. Devices go on writing meanwhile. Unfinished uploads are taken out of the copied journal, because their pieces are not in the backup.
- **B4.** A backup is a folder, or one `.tar` file when the name ends in `.tar`. Both hold the same files under the same names as the data folder, and `obsidockd-backup.json`, which lists every file with its size and SHA-256, the version of each database, and what each vault held.
- **B5.** A backup is written under a name that ends in `.partial` and renamed when it is complete. A backup that was interrupted never looks like a finished one.
- **B6.** The backup never writes over anything. If the name is taken, it refuses. A place inside `db`, `blobs`, `vaults` or `evidence` is refused too. With no place named, the backup goes into `backups/` inside the data folder, as one file named by the time, and the command says to copy it to another disk.
- **B6a.** One backup runs at a time. A second one asked for meanwhile is refused.
- **B7.** If a content is already missing or damaged on the server, the backup is still made, says which notes are affected, records them in its list, and the command ends with code 3.
- **B8.** If files in the data folder were edited by hand and the server has not taken them in, the backup holds the server's version, and says so.
- **B9.** The backup holds the server's secret and the notes in plain form. The command says to keep it private.

### 4.2 Check

- **C1.** `itsyncs verify` reads a whole backup and changes nothing.
- **C2.** It checks: the list is there and readable; every listed file is there with the right size and SHA-256; nothing else is there; every database opens and passes SQLite's own check; every content the journal names is in the backup under the name of its own hash.
- **C2a.** The databases are opened as copies in a temporary place, so that not even SQLite touches the backup. Where the system's temporary folder has no room (a container's is small), the copies go beside the backup, and are removed again.
- **C3.** It ends with code 0 and one line of what the backup holds, or with code 1 and one line for each thing that is wrong.

### 4.3 Restore

- **S1.** `itsyncs restore` first checks the backup as in 4.2. A damaged backup is refused before anything is written.
- **S2.** A backup made by a newer server is refused with the versions named. A backup made by an older server is fine: the next start brings it forward (section 3).
- **S3.** The target folder must not be in use. A running server on it is always a refusal.
- **S4.** The target folder must be empty or new. Folders named `backups` and `lost+found` do not count. If it is not empty, the restore refuses and explains `--replace`.
- **S5.** `--replace` deletes nothing. It works only on a folder that is an ItSyncs data folder, and moves what is there into `replaced-<time>/` inside the same folder before it restores. Any other folder with things in it is refused.
- **S6.** While the restore runs, the folder holds `restore-in-progress.txt`. A server refuses to start from a folder with that file and says to run the restore again.
- **S7.** The restore writes the databases and the contents, checks each SHA-256 again while writing, then writes the current notes as plain files into `vaults/`, each as the journal says it was last written there.
- **S8.** At the end the command opens the restored folder the way the server does, closes it again, and says what it holds. So "restore finished" means "a server starts from this".
- **S9.** The devices may know newer things than the backup. The server notices that by itself when they connect, stops syncing and asks the owner (`status`, then `action confirm-restore`, `action confirm-device-list`). The restore command says so at its end. This part exists already and is not changed here.

## 5. Export

- **E1.** `itsyncs export --vault <name> --to <folder>` writes the vault's current files as plain files, at their paths, with their exact contents. It works while the server runs, and without a running server.
- **E2.** The source is the journal and the contents, not the plain files in `vaults/`, so the export is what the server would give a new device at that moment.
- **E3.** The target must be empty or new. The export never writes over a file.
- **E4.** Layout: `<folder>/<vault>/` holds the notes and nothing else, so it can be opened as a vault right away. `<folder>/export.json` lists every file with its size and SHA-256.
- **E5.** `--history` also writes every kept version of every file, deleted files too, below `<folder>/<vault>-history/`: `kept/<path>/` for files that exist and `deleted/<path>/` for deleted ones. A version is named by its number and its time, and keeps the file's ending, so it opens in the same program.
- **E6.** A name this computer cannot hold (for example `a:b.md` on Windows), or two names that differ only in case on a disk that does not tell them apart, is written into `<folder>/<vault>-names-changed/` under a name the computer can hold. The command says how many, and `export.json` lists each with its real path.
- **E7.** A content that is missing or damaged on the server is not skipped quietly: the command lists it and ends with code 3.

## 6. Retention and a full disk: design, not built

Section 6 is in `retention.md` beside this file, with the questions for the owner.

## 7. Commands

All of them are part of the `itsyncs` command, so they work in Docker as `docker exec itsyncs itsyncs ...`, and through the try tooling as `node dist/try/server.mjs ...`.

| Command | Needs a running server? |
|---|---|
| `backup [--to <folder or file.tar>]` | No. With a running server it is done by that server; without one the command opens the data folder itself |
| `verify --from <backup>` | No |
| `restore --from <backup> --to <data folder> [--replace]` | The target must not be in use |
| `export --vault <name> --to <folder> [--history]` | No, as for `backup` |
| `data-version` | No. Shows the version of each database and what this server knows |

Exit codes: 0 done; 1 refused or failed, nothing was changed unless the message says so; 3 done, but the server's own data has damage that could not be copied; 64 wrong words on the command line.

## 8. What the tests prove

- A fixture of every data-folder version opens, ends at the current versions and holds the same notes; a safety copy is there exactly when something was older.
- A newer folder is refused and not one byte of a database changes.
- A process killed inside the update, at several points, leaves a folder the next start brings forward with nothing lost.
- A backup made while another process commits holds a journal that matches its contents; restored, a store opens from it and holds exactly the state of one moment.
- A backup made while changes to the plain files are still waiting restores to a folder where they finish with no finding.
- A changed byte, a missing file, a cut-off archive and a changed list are each detected by `verify` and refused by `restore`.
- An export of a store with moves, deletes and binary files has the right paths and bytes, and with `--history` every kept version.
- The commands run end to end against a real server process.

## 9. Not in this feature

- Deleting history (section 6 is the design).
- A schedule for backups, and copies to another machine. The guide says how to do both with the system's own scheduler and with restic.
- Buttons on the admin page. The functions they will call are listed in `notes.md`.
- Encrypting a backup. The guide says to put it on an encrypted disk or into restic, which encrypts.
