# Health and logs

How to see that the server runs well, what its messages mean, and what to do when it does not start.

On this page:

- [Is it running?](#is-it-running)
- [What waits for you](#what-waits-for-you)
- [The log](#the-log)
- [The server does not start](#the-server-does-not-start)
- [The admin's data is gone or damaged](#the-admins-data-is-gone-or-damaged)
- [What is in the data folder](#what-is-in-the-data-folder)

## Is it running?

```sh
docker compose ps
```

`(healthy)` means that the server answers. Docker asks it every 30 seconds. After a start it can say `(health: starting)` for half a minute.

For more:

```sh
docker exec itsyncs itsyncs status
```

| In the answer | It means |
| --- | --- |
| `"phase": "serving"` | Good. The server syncs |
| `"phase": "held"` | The server stopped syncing and waits for you, for example after a restore: [After the restore](BACKUP-AND-UPDATES.md#after-the-restore-your-devices) |
| `"admin": "ready"` | The first setup is done |
| `"contentBytes"` | The space your notes and their history take |

The admin page shows the same under **Overview** and **Health and backup**.

## What waits for you

```sh
docker exec itsyncs itsyncs attention
```

An empty answer (`"holds": []`, `"findings": []`, `"alerts": []`) means that nothing waits. The admin page shows the same under **Decisions** and **Alerts**, in plain words. On the command line:

| You see | It means | What to do |
| --- | --- | --- |
| Something under `holds` | More than 20 files were deleted within 24 hours, so this delete waits. The file is still there | On the admin page: **Decisions**. Or `action accept-hold --vault notes --target <holdId>` deletes it, and `action restore-hold --vault notes --target <holdId>` keeps it |
| Something under `findings` | A file in the server folder is missing, unreadable or was changed by hand. Nothing was deleted | On the admin page: **Decisions**. Or `action use-disk-version --vault notes --target <findingId>` takes the file as it is on the disk, where that is possible |
| `quota` | The disk is nearly full. Devices keep their changes and wait | Free some space: [Disk space](DISK-SPACE.md). Devices go on by themselves |
| `upload-refused` | A device sends more at once than there is room for | Usually nothing: it tries again. If it repeats, look at the free space and at that device |
| `content-damaged`, `content-missing` | Stored content on the disk is broken | Check the disk, then [bring back a backup](BACKUP-AND-UPDATES.md#3-bring-a-backup-back) |
| `restore-detected` | The server's data is older than what devices were already given | Look at the list of devices, then confirm: [After the restore](BACKUP-AND-UPDATES.md#after-the-restore-your-devices) |
| `same-name-renamed` | After an update, two files counted as one name. Both are kept, and the newer got another name | Nothing. The line names both files. Rename either as you like |
| `same-name-waiting` | The same, but the server could not rename the file yet. Both files are kept as they are | Nothing: the server tries again at its next start. You can also rename one of the two yourself |
| `name-not-on-server-disk` | The computer the server runs on cannot hold a file of this name | Nothing. The file is safe and syncs. Only its plain copy in the server folder is left out |
| `name-refused` | A file has a name no device takes (nothing visible in it). It is kept on the server | Rename it on the device that has it |

Each `action` is run as `docker exec itsyncs itsyncs action ...`.

## The log

```sh
docker compose logs --tail 50
```

The server writes one line for each thing that happens. A line has a time, a level (`info`, `warn` or `error`) and a code, such as `"code":"serving"`. After a start, a few lines in plain words say what to do next.

- For more detail, set `ITSYNCS_LOG_LEVEL` to `debug`: [Settings](SETTINGS.md#the-log).
- When you [report a problem](GET-HELP.md), send the last 100 lines: `docker compose logs --tail 100`.

## The server does not start

The server never starts on data it does not understand, and never changes such data. The last lines of the log say why:

```sh
docker compose logs --tail 20
```

| The log says | What to do |
| --- | --- |
| `unknown setting ...` | A line under `environment:` in `compose.yaml` has a name the server does not know. Correct it: [Settings](SETTINGS.md) |
| `... must be ...` | A setting has a value the server cannot use. The message names the setting |
| `/data cannot be used (EACCES)` | The folder for the data does not belong to the server's user: [The data in a folder of your choice](INSTALL-DOCKER.md#the-data-in-a-folder-of-your-choice) |
| `another itsyncs already uses ...` | Two servers have the same data. Stop one |
| `... written by a newer version ...` | The data is from a newer server. Start the newer version again |
| `a restore into this folder did not finish` | A restore was interrupted. [Run it again](BACKUP-AND-UPDATES.md#if-the-restore-is-interrupted) |
| `the data cannot be brought to the new name rules` | [The update to journal 4](BACKUP-AND-UPDATES.md#the-update-to-journal-4-which-names-are-one-file) says what to do |
| `the journal is missing or empty ...` | The folder `db` is gone while notes are there. Bring back a backup. The notes are untouched |
| `the journal's database is damaged` | Check the disk, then bring back a backup |

Docker also shows the code the server ended with (`docker compose ps -a`):

| Code | Meaning |
| --- | --- |
| 0 | It was stopped, and it finished what it was writing |
| 64 | A setting or a command was wrong |
| 70 | It crashed. The log has a line `crashed`. Please [report it](GET-HELP.md) |
| 75 | Another server uses the same data |
| 78 | The data cannot be used as it is |

With `restart: unless-stopped`, as in `compose.yaml`, Docker starts the server again after each of these. So a server that cannot start shows as `Restarting`.

## The admin's data is gone or damaged

The admin page keeps its own data in one file, `db/admin.sqlite` in the data folder. When that file is missing or cannot be read, the server runs on **without** its admin page. Devices sync, and the log says `admin-data-missing` or `admin-data-unusable`. The page itself says "The admin's data on the server is gone or damaged."

First try to put the file back from a backup. With no backup:

1. Stop the server: `docker compose stop`. If the damaged file is still there, delete it: `docker compose run --rm --no-deps itsyncs rm -f /data/db/admin.sqlite`.
2. Add the line `ITSYNCS_RESET_ADMIN: "yes"` under `environment:` in `compose.yaml`.
3. Start it: `docker compose up -d`. The log shows a new setup code.
4. Open the admin page and choose the new password. Until then no device syncs, and none loses anything.
5. Take the line away again, and run `docker compose up -d`.

Notes, history and devices are not touched. Names you gave to devices, dismissed alerts and the recovery codes are lost.

With only one of the two, the file gone or the setting, nothing is reset. This is so that nobody who can only delete a file, or only change a setting, becomes the admin.

## What is in the data folder

In Docker the data folder is `/data` in the container, kept in the volume `itsyncs_itsyncs-data`.

| Folder | Holds |
| --- | --- |
| `vaults` | Your notes as plain files: the server folder |
| `blobs` | Every version of every file, and uploads in progress |
| `db` | The record of every change, the connected devices (their tokens only as hashes), the codes, the alerts and the server's secret |
| `db/admin.sqlite` | The admin's account (password and codes as hashes, the authenticator's key, passkeys), sessions, settings of the page |
| `evidence` | What devices were last given, so that the server notices when its data is older than that |
| `backups`, `exports` | Backups and exports that a command wrote there, until you move them out |
| `before-update`, `replaced-<time>` | Safety copies from an update or a restore. You delete them when you are sure: [Backup, restore, export and updates](BACKUP-AND-UPDATES.md) |

Do not change files in the data folder while the server runs, and never copy the folder as a backup: use the [backup command](BACKUP-AND-UPDATES.md#1-back-up).
