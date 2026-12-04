# Server data safety: notes for whoever works on it next

## Functions for the admin page

The admin page should call these and nothing lower. They are on the storage the server already holds: `storage.data` (type `DataSafety`, in `packages/server-app/src/data-safety.ts`). It is absent only where the server keeps nothing on a disk (the in-memory storage of tests).

| Call | What it does | Answers |
|---|---|---|
| `storage.data.backupNow({ to })` | A complete backup now, while devices sync. `to: null` writes `backups/itsyncs-backup-<time>.tar` inside the data folder. A name ending in `.tar` gives one file, any other a folder | `Promise<BackupReport>`: where it is, files, bytes, each vault's counts, `notCopied` (contents the server itself has lost), `findings`, `tookMs` |
| `storage.data.exportVault({ vault, to, history })` | The vault as plain files in an empty folder, with every kept version when `history` is true | `Promise<ExportReport>`: the folder to open, counts, `renamed`, `notExported` |
| `storage.data.versions()` | The version of each database of the data folder and whether it is current | `readonly DatabaseState[]` |
| `storage.data.directory` | The data folder, to show where the backups are | `string` |

- Both promises reject with a `DataSafetyRefusal` (from `@obsidockd/server-store`) when nothing was done: `.refusal` is a code (`target-taken`, `target-inside-data`, `backup-running`, `no-such-vault`), `.message` is a whole sentence for a person, `.details` is a list of lines. Any other rejection is a failed disk call with a system code (`ENOSPC`, `EACCES`).
- `dataRoutes(storage.data)` in the same file already turns them into `POST /backup` and `POST /export` handlers with status 200 or 409 and a body `{ error, message, details }`. The control socket uses it. The admin API can use the same handlers, or call the functions directly.
- A backup or export of a large vault takes minutes. The functions give other requests their turn while they copy, so the page stays alive. They do not report progress yet: `createBackup` and `exportVault` in the store take an `onProgress` option that `DataSafety` does not pass on. Passing it on is the natural next step for a progress bar.
- **Where the browser gets the file.** These functions write on the server's disk. A "Download backup" button needs one more piece that is not built: a route that streams a finished file from `backups/` to the signed-in admin. A backup holds the server's secret, so that route must demand a fresh password check.
- Not for the page while the server runs: `restoreBackup`. A restore needs the server stopped. It stays a command.
- For a "last backup" line on the page: list `backups/` in `storage.data.directory`, and call `verifyBackup(file)` from `@obsidockd/server-store` for "checked just now". Both only read.

The lower functions, in `@obsidockd/server-store`: `createBackup(store, options)`, `verifyBackup(from)`, `restoreBackup(options)`, `exportVault(store, options)`, `inspectDataFolder(directory)`, `prepareDataFolder(directory)`, `backupWords(list, bytes)`, `sizeWords(bytes)`.

## Decisions

1. **No new npm dependency.** SQLite's online backup is `backup()` of `node:sqlite`. The archive is a tar writer and reader of about 200 lines (`tar.ts`), because Node has none. It writes plain ustar that any tar program lists and unpacks (checked with the system's `tar -tf`).
2. **The journal's version is the data folder's version.** There is no extra version file. Each database carries `user_version`. A change of files outside the databases must raise the journal's version and do its file work in that step.
3. **The look before a start reads no database through SQLite** when the file has no write-ahead log beside it: the version is in the first 100 bytes of the file. So "a newer folder is refused and nothing is changed" holds to the byte, and no `-wal` or `-shm` file appears.
4. **Newer admin data does not stop the server.** That was the behaviour before (the server runs without its page and says so), there is a test for it, and sync needs nothing of the admin data. Newer journal or restore evidence does stop it.
5. **The admin database's version is named twice**: in `admin-records.ts` (not mine to change) and as `ADMIN_DATA_VERSION` in `data-folder.ts`. The test "the list of databases names the version each is made with" fails when they differ. **Whoever raises the admin version must raise `ADMIN_DATA_VERSION` too**, or an older admin database gets no safety copy before its change.
6. **Safety copies are never removed by the server**, and a second start after a killed update makes a second copy rather than trusting the first.
7. **A backup does not hold the plain files in `vaults/`.** A copy of them taken while the server writes would not match the copied journal. A restore writes them from the journal and the contents, each file as the journal says it was last written there (`files.last_applied`), so a change that was still waiting finds the disk as it left it. Tested with waiting edits, a waiting move, a waiting create at the moved-from path and a waiting delete.
8. **Unfinished uploads are taken out of the copied journal.** Their pieces are not in a backup. The device sends them again.
9. **The restore evidence is in the backup, copied before the journal.** So it is never ahead of the journal, a restored folder starts without a false alarm, and the engine's own check finds a real difference when a device that knows more connects (FR-079, FR-080). Tested end to end: the server holds, the owner confirms, the device sends what is newer.
10. **Removal of contents is paused during a backup and an export** (`holdContent`). Nothing removes history yet, so today this only stops the sweep of abandoned uploads. A later retention feature gets the pause for free, because `releaseContent` itself refuses while it is on.
11. **`--replace` moves, never deletes**, and works only on a folder that is a data folder. A folder with other things in it is refused with and without `--replace`, so a mistyped path cannot be rearranged.
12. **A backup with content the server already lost is still made**, lists what is lost, and ends with code 3. Refusing the whole backup because one old version is damaged would leave the owner with nothing.
13. **One tar file, not compressed.** Notes compress well, pictures do not, and a plain tar can be opened anywhere. restic and every other backup program compress on their own.
14. **Export layout**: the notes folder holds only notes, so it opens as a vault. The list and the history are beside it, not in it.
15. **A backup with no place named goes into `backups/` inside the data folder.** In Docker that is the one place that is always writable, and `docker cp` gets it out. The command says that it is on the same disk and must be copied away.
16. **The check of a backup copies its databases to a temporary place before it opens them.** Where the system's temporary folder is too small (the container's is 16 MB), the copies go beside the backup, or for a restore into the target folder.
17. **`backup` and `export` with no running server open the data folder themselves.** That takes the folder's lock and does what a start does (it would bring an older folder forward). It refuses a folder with no journal instead of making an empty one.

## What is not done, and what was not checked

- **Docker.** The commands in the guide for Docker were written from the compose file and not run: I did not build or start the image.
- **No button, no download route** on the admin page. `POST backup` and `POST export` in `admin/api.ts` still answer 501 (not mine to change).
- **`packages/server-app/README.md` section 4** still tells people to stop the server and copy the folder. It should point to `docs/BACKUP-AND-UPDATES.md` (not mine to change).
- **No schedule** inside the server, and old backups are not thinned.
- **No progress** while a long backup or export runs. The command prints when it is done.
- **Large data was not measured.** The tests use a few hundred files. Times for 200,000 files, and the pause of other requests during SQLite's own check of a large copy, are not known. Each content up to 16 MB is read into memory once while it is copied.
- **The archive's limit for one file larger than 8 GiB** (the binary size field) is written by rule and not tested with a real file of that size.
- **Only Windows was run.** Flushing folders after a restore, and names that differ only in case, behave differently on Linux and macOS. The code handles both, and the tests assert the Windows results exactly and the other systems' loosely.
- **A full disk in the middle of a backup or a restore** is handled by the code (the partial backup is removed; the restore leaves its mark and says to run again), and only the backup's side has a test, with a made-up failure, not a real full disk.
- **Two more fixtures are wanted in time**: one when the journal next changes, and one of a folder written by the first released version.
- The messages name the command as `itsyncs ...`, also when it was run through the try tooling.
