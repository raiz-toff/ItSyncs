# Backup, restore, export and updates

This guide is for the person who runs an ItSyncs server in Docker, as [the install guide](INSTALL-DOCKER.md) sets it up. It answers these questions:

1. [How do I back up, and how do I know that it worked?](#1-back-up)
2. [How do I check a backup?](#2-check-a-backup)
3. [How do I bring a backup back?](#3-bring-a-backup-back)
4. [How do I get my notes out as ordinary files?](#4-export-your-notes)
5. [What happens to my data when I update the server?](#5-updating-the-server)
6. [How do I move the server to a new computer?](#6-move-to-a-new-computer)

Run every command in the folder with your `compose.yaml` (the install guide names it `itsyncs`), on the server's computer. If a command answers `permission denied`, put `sudo` in front of it.

You never have to stop the server to make a backup or an export.

---

## 1. Back up

Once, download the backup script into the folder with your `compose.yaml`, and make a folder for the backups:

```sh
curl -fsSLO https://raw.githubusercontent.com/raiz-toff/ItSyncs/main/docs/nightly-backup.sh
mkdir -p ~/itsyncs-backups
```

Then one command makes a backup:

```sh
sh nightly-backup.sh ~/itsyncs-backups
```

The script is short, and you can read it first: [`nightly-backup.sh`](nightly-backup.sh).

The server keeps running and no device is interrupted. The last line you see is:

```text
OK itsyncs-backup-2026-12-03T05-24-47Z.tar
```

What the command does:

1. The server writes a backup of everything, in one file.
2. The file is moved out of the server's own space into your folder.
3. The whole file is read again and checked. Only a backup that is whole gets its name.
4. Backups older than 14 days are deleted from your folder. For another number, add it at the end, for example `sh nightly-backup.sh ~/itsyncs-backups 30`.

The backup is **one file**. It holds every note, every older version of every note, deleted notes, your devices, the admin account and the server's secret. Whoever has this file can read your notes, so keep it as private as the notes themselves.

### Back up every night

Run `crontab -e` and add this line. It makes a backup at 03:15 every night:

```sh
15 3 * * * sh $HOME/itsyncs/nightly-backup.sh $HOME/itsyncs-backups
```

The line is right when the script is in the folder `itsyncs` in your home folder. If your `docker` commands need `sudo`, run `sudo crontab -e` and write the two folders in full, such as `/home/me/itsyncs/nightly-backup.sh`.

### See that it really worked

Every run adds one line to the file `backup.log` in your backup folder. Look at it the next morning, and then now and then:

```sh
tail -n 3 ~/itsyncs-backups/backup.log
```

```text
2026-12-01 03:15 OK itsyncs-backup-2026-12-01T03-15-01Z.tar
2026-12-02 03:15 OK itsyncs-backup-2026-12-02T03-15-01Z.tar
2026-12-03 03:15 FAILED: no new backup was made. Run this script by hand to see why.
```

- The last line has today's date and `OK`: the backup was made, and it was checked.
- `FAILED`: there is no new backup. The older ones are still there. Run the command of section 1 by hand, and it says what is wrong.
- No line for today: the scheduler did not run the command. Check the line in `crontab -e`.

The admin page does not show the backups.

### Copies on another computer

A backup on the same disk as the server does not help when that disk dies. Point a backup program you trust at your backup folder. [restic](https://restic.net) is a good one: it encrypts, and it stores each content only once however many backups you keep.

```sh
restic -r sftp:me@other-computer:/backups/itsyncs backup ~/itsyncs-backups
```

Do **not** point a backup program at the server's live data (the Docker volume) while the server runs. A copy taken that way can hold a database from one moment and contents from another. Always back up the files that the command above made.

### If the backup warns you

- `WARNING ... the server itself has lost contents`: the disk has already damaged or lost some stored content. The backup holds everything else and lists what is lost. Check the disk, and look for these notes in an older backup. Run `docker exec itsyncs itsyncs attention` to see them.
- `Note: N files in the data folder differ from what the server holds`: someone edited files directly in the server's data. The backup holds the server's version.

---

## 2. Check a backup

The command of section 1 checks every backup it makes. To check a backup file again later, for example after you copied it to another disk, go to the folder with the file and run:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/backups:ro" ghcr.io/raiz-toff/itsyncs \
  itsyncs verify --from /backups/itsyncs-backup-2026-12-03T05-24-47Z.tar
```

```text
The backup is whole: /backups/itsyncs-backup-2026-12-03T05-24-47Z.tar
  1 vault, 314 notes and other files, 400 versions in the history, 1.7 MB, made 2026-12-03T05:24:47.840Z.
  Every file in it was read and has the bytes that were backed up.
```

It reads the whole backup, compares every file with its checksum, and changes nothing. It needs no running server.

If something is wrong you see `The backup is NOT whole` and a line for each problem. Do not rely on that backup. Use another copy, or make a new one.

---

## 3. Bring a backup back

For example: you want yesterday back. Three commands, with the name of your backup file in the second:

```sh
docker compose stop
docker compose run --rm --no-deps -T itsyncs \
  sh -c 'cat > /tmp/backup.tar && itsyncs restore --from /tmp/backup.tar --to /data --replace' \
  < ~/itsyncs-backups/itsyncs-backup-2026-12-03T05-24-47Z.tar
docker compose up -d
```

The first stops the server: a restore never writes into data that a server is running on. The second gives the backup file to the server's program, which checks it and then puts it in place. The third starts the server again.

A restore **deletes nothing**. What the server held before is moved into a folder named `replaced-<time>` inside the server's data.

### What you see

```text
Restored into: /data
  1 vault, 314 notes and other files, 400 versions in the history, 1.7 MB, made 2026-12-03T05:24:47.840Z.
  314 notes and other files written below vaults.
  What was in the folder before is now in /data/replaced-2026-12-03T05-26-31Z. Nothing was deleted. Delete that folder yourself once you are sure.
  Checked: a server starts from this folder.
Next:
  1. Start the server on this folder.
  2. Your devices may hold newer changes than this backup. The server notices that by
     itself, stops syncing and waits for you. Run:  itsyncs status
     ...
```

"Checked: a server starts from this folder" means that the command opened the restored data the same way the server does. The backup is checked before anything is written, so a damaged backup is refused and your data stays as it was.

The server's own messages name commands in a short form, such as `itsyncs status`. In Docker, put `docker exec itsyncs` in front, as this guide does.

### After the restore: your devices

Your phone and laptop may have notes that are newer than the backup. Nothing is thrown away:

1. When the first device connects that knows more than the backup, the server stops syncing and waits for you. This shows `"phase": "held"`:

   ```sh
   docker exec itsyncs itsyncs status
   ```

2. Look at the list of devices. If it is right, say yes to both questions:

   ```sh
   docker exec itsyncs itsyncs devices
   docker exec itsyncs itsyncs action confirm-restore
   docker exec itsyncs itsyncs action confirm-device-list
   ```

3. Each device then compares everything it has with the server and sends what is newer. Nothing is deleted on either side. Where both sides changed a note, you get both versions.

### If the restore is interrupted

If the computer loses power in the middle, no server starts from the data, and the log says that a restore did not finish. Run the same three commands again. The backup is not harmed by an interrupted restore.

### When you are sure

The folder `replaced-<time>` holds what was there before. The server never touches it, and it can be large. Delete it when you are sure that the restore is what you wanted. The answer of the restore shows its name:

```sh
docker exec itsyncs rm -r /data/replaced-2026-12-03T05-26-31Z
```

---

## 4. Export your notes

Your notes are yours. At any time you can get them out as ordinary files, with or without their history, and open them with anything. The server keeps running.

```sh
docker exec itsyncs itsyncs export --to /data/exports/my-notes
docker cp itsyncs:/data/exports/my-notes ~/my-notes
docker exec itsyncs rm -r /data/exports/my-notes
```

The first command writes the export inside the server's data. The second copies it into your home folder. The third removes it from the server's data again.

```text
Exported the vault notes to: /data/exports/my-notes
  314 files, 103 kB, as the server held them at 2026-12-03T04:51:07.180Z.
  Open this folder as a vault, or copy it anywhere:  /data/exports/my-notes/notes
  The list of everything, with sizes and SHA-256:  /data/exports/my-notes/export.json
```

- The folder `notes` inside `~/my-notes` holds your notes and nothing else, at the same paths as in your vault. You can open it in Obsidian as a vault right away.
- The place you name after `--to` must be empty or not exist yet. An export never writes over a file.

### With the history

Add `--history` to the first command:

```sh
docker exec itsyncs itsyncs export --to /data/exports/my-notes --history
```

This also writes every version the server keeps, of deleted notes too, into `notes-history`:

```text
notes-history/kept/projects/plan.md/0001 2026-12-03T04-50-18Z.md
notes-history/kept/projects/plan.md/0002 2026-12-03T04-50-25Z.md
notes-history/deleted/old/draft.md/0001 2026-11-30T09-12-44Z.md
```

Each note has a folder with its name. In it, each version is one file, numbered from the oldest, with the time the server received it (in UTC). A version keeps the note's file ending, so it opens in the same program.

### Names your computer cannot hold

Some names are fine on a phone or a Mac but not on Windows (for example `What: a plan?.md`), and some disks treat `Plan.md` and `plan.md` as one name. Such files are written into a folder that ends in `-names-changed`, under a name the computer can hold, and `export.json` lists each of them with its real path. The command tells you how many there were.

---

## 5. Updating the server

The server never updates itself. The admin page tells you when there is a newer version, and shows the steps of this section under **How to update**. Do them on the computer the server runs on.

With Docker there are two ways. Use the one that fits how you installed the server.

**With the published image.** This is for you if you installed ItSyncs with the file `compose.yaml` alone, as the install guide says: Docker downloads the server.

1. Make a backup first.

   ```sh
   mkdir -p ~/itsyncs-backups
   sh nightly-backup.sh ~/itsyncs-backups
   ```

2. Get the new version and start it. Run both lines in the folder with your `compose.yaml`. If you wrote a version number into `compose.yaml`, write the new number there first.

   ```sh
   docker compose pull
   docker compose up -d
   ```

**From the source.** This is for you if you build the server yourself, with the file `compose.build.yaml`.

1. Make a backup first.

   ```sh
   mkdir -p ~/itsyncs-backups
   sh docs/nightly-backup.sh ~/itsyncs-backups
   ```

2. Get the new source, build it and start it. Run both lines in the folder with the source.

   ```sh
   git pull
   docker compose -f compose.yaml -f compose.build.yaml up -d --build
   ```

Then update the plugin on each device, the way you installed it. With BRAT, run its command "Check for updates to all beta plugins and UPDATE". The **Devices** page shows the plugin version of each device. More: [Update the plugin](INSTALL-PLUGIN.md#update-the-plugin).

Your notes, their history and your devices stay: they are in the volume, not in the container. Devices notice a short pause while the server starts again. If the new version does not start, the log says why.

A server that does not run in Docker is updated as [section 8](#8-without-docker) says.

### What the server does to your data in an update

When a new version of the server needs to change how it stores its data, it does that by itself at its first start, and it is careful about it:

1. Before it changes anything, it looks at all its databases.
2. It writes a **safety copy** of every database it is about to change into `before-update/<time>/` inside its data, and checks that copy.
3. It changes each database in one step that either happens completely or not at all. If the power fails in the middle, the next start finds the old data untouched and does it again.
4. It starts.

You see one line in the log for each database that was brought forward (`data-folder-updated`). You do nothing.

The safety copy holds the databases only. A backup holds everything and can be moved to another computer. That is why you make a backup first.

### New versions

The admin page tells you when a newer version of ItSyncs exists: a notice on the **Overview**, and the part **New versions** under **Settings**. The server only tells you. It never updates itself. You update when you choose to, with the steps above, and the page shows them again under **How to update**.

**What the check asks, and of whom.** The server asks GitHub's public API for the newest release of the public repository `raiz-toff/ItSyncs`: one request to `https://api.github.com/repos/raiz-toff/ItSyncs/releases/latest`. It asks once a few minutes after a start, then once a day at most, and when you press **Check now**. The request says which program asks (`User-Agent: ItSyncs`) and in which form it wants the answer, and nothing else: no version, no id of your server, no names, no counts, nothing about your notes or your devices. Like every request on the internet, it shows GitHub the internet address it comes from. The server contacts no other host, and it has no telemetry: it never reports to anybody how it is used. Of GitHub's answer the server keeps one thing, the version number. It shows no text that GitHub sent.

**A server with no way out to the internet** is fine. **Settings** then says "Could not reach GitHub", and nothing else changes. Sync does not depend on the check.

**Turn it off.** On the admin page: **Settings**, **New versions**, the switch **Check for new versions**. That works at once, with no restart. Or turn it off where the server is started, so that the page cannot turn it on: add this line under `environment` in `compose.yaml`, and run `docker compose up -d`.

```yaml
ITSYNCS_UPDATE_CHECK: "no"
```

While the check is off, the server asks GitHub nothing, and **Settings** says "Update check is off".

**The plugin** has the same version number as the server. After you updated the server, update the plugin on each device. The **Devices** page marks a device whose plugin is older than the server.

### See the version of your data

```sh
docker exec itsyncs itsyncs data-version
```

```text
Data folder: /data
  the restore evidence  version 1   current
  the journal           version 4   current
  the admin data        version 4   current
This server (0.1.0) writes: the restore evidence 1, the journal 4, the admin data 4.
```

### The update to journal 4: which names are one file

Journal 4 brings the rules for file names that the plugin already uses. The server and every device now agree on which names are the same file, also for names like `Straße.md` and `STRASSE.md`, `İstanbul.md` and `istanbul.md`, or a name with an emoji. The update never changes a name by itself and never touches a note's text. Three things can happen, all rare:

- **Two of your files now count as one name**, because some phones and computers cannot tell them apart. Both files are kept. The older one keeps its name. The other gets a name like `STRASSE (same name 2).md`, as an ordinary rename that every device shows. `itsyncs attention` then holds a line `same-name-renamed` that names both files. Rename either of them as you like.
- **A file has a name the rules do not take** (a name with nothing visible in it). The file stays on the server with its history, and `itsyncs attention` holds a line `name-refused`. Rename it on the device that has it.
- **The server will not start and says `the data cannot be brought to the new name rules`.** It names two files and changed nothing. Start the version you had before, rename one of the two on any device, let it sync, and start the new version again.

### If you start an older server on newer data

It refuses, changes nothing, and says so in the log:

```text
itsyncs will not start: this data was written by a newer version (schema 5, this server knows 4). Nothing was changed in /data. ...
```

Start the newer version again. Your data is exactly as it was.

### Going back to an older version

Updates only go forward. To go back to the older server you need the data as it was before the update:

1. In `compose.yaml`, write the number of the older version in place of `latest` in the line `image:`, for example `ghcr.io/raiz-toff/itsyncs:0.1.0`.
2. Get that version: `docker compose pull`.
3. Bring back the backup you made before the update, with the three commands of [section 3](#3-bring-a-backup-back).

Changes your devices made after that backup are no longer on the server. The devices send them again, as after any restore.

If you made no backup before the update, the safety copy in `before-update/<time>/` can still take the databases back. The `README.txt` in that folder lists what it holds. This is work by hand inside the server's data, so ask for help before you try it.

### Cleaning up

The server never deletes a safety copy. Once the new version has run well for a few weeks, you may delete the folders in `before-update`:

```sh
docker exec itsyncs sh -c 'rm -r /data/before-update/*'
```

---

## 6. Move to a new computer

1. **On the old computer**, make a backup, then stop the server so that no device sends it anything more:

   ```sh
   sh nightly-backup.sh ~/itsyncs-backups
   docker compose stop
   ```

2. Copy the newest backup file to the new computer, for example with `scp`:

   ```sh
   scp ~/itsyncs-backups/itsyncs-backup-2026-12-03T05-24-47Z.tar me@new-computer:
   ```

3. **On the new computer**, do steps 1 to 3 of [the install guide](INSTALL-DOCKER.md#install): get the file `compose.yaml`, get an HTTPS address, write the address into `compose.yaml`. Do not start the server yet.

4. Bring the backup in, and start the server. These are the commands of [section 3](#3-bring-a-backup-back), without the first:

   ```sh
   docker compose run --rm --no-deps -T itsyncs \
     sh -c 'cat > /tmp/backup.tar && itsyncs restore --from /tmp/backup.tar --to /data --replace' \
     < ~/itsyncs-backup-2026-12-03T05-24-47Z.tar
   docker compose up -d
   ```

   The first of them downloads the server too.

5. Sign in on the admin page with the password you had. Your recovery codes are the same too.

6. Do [After the restore: your devices](#after-the-restore-your-devices).

7. Set up the nightly backup on the new computer ([section 1](#1-back-up)). When all devices sync again, delete the data on the old computer: `docker compose down --volumes`.

### The address of the server

Each device remembers the address it was connected with.

- **The address is the same as before:** the devices find the server by themselves. You do nothing on them. With a domain of your own, point the name to the new computer. With Tailscale, the address is the name of the computer, so give the new computer the name the old one had: rename or remove the old one first on Tailscale's admin page.
- **The address is new:** each device must be connected again, at the new address: [Connect again after the address changed](CONNECT-A-DEVICE.md#connect-again-after-the-address-changed). Nothing is deleted. Every file is compared with the server.

---

## 7. What the answers mean

| You see | It means | What to do |
|---|---|---|
| `No backup was made: ... is there already` | The place you named exists. Nothing was written over | Give another name |
| `No backup was made: ... is inside the server's own data` | The place is inside `db`, `blobs`, `vaults` or `evidence` | Use `/data/backups/...` |
| `No backup was made: another backup is being made right now` | Two at once | Wait for the first. If no other backup runs, a backup that failed before left this behind, which is a known fault of this version: run `docker compose restart` |
| `No backup was made: the server could not write there` | Wrong rights, or the disk is full. The server's data was not touched | Free space. In Docker, name a place below `/data/backups/` |
| `Error response from daemon: ... is not running` | The server is stopped | `docker compose up -d` |
| `The backup is NOT whole` | A file in it is missing or changed | Use another copy. Make a new backup |
| `Nothing was restored: the backup ... is damaged` | The check before the restore failed. Your data was not touched | Use another backup |
| `Nothing was restored: a server is running on ...` | The data is in use | `docker compose stop`, then restore |
| `Nothing was restored: ... already holds the data of a server` | `--replace` is missing | Use the command of section 3 as it is written. What is there is moved aside, not deleted |
| `Nothing was restored: this backup was made by a newer server` | The backup is from a newer version than this server | Use that version of the server, or a newer one |
| `itsyncs will not start: a restore into this folder did not finish` | A restore was interrupted | Run the commands of section 3 again |
| `itsyncs will not start: ... written by a newer version` | The data is from a newer server | Start the newer server |
| `itsyncs will not start: the data cannot be brought to the new name rules` | Two names that the message gives cannot both be kept. Nothing was changed | Start the version you had before, rename one of the two on a device, let it sync, start the new version again |
| `Nothing was exported: ... is not empty` | The export folder has files in it | Give an empty folder |

### Exit codes, for scripts

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Refused or failed. Nothing was changed unless the message says so |
| 3 | Done, but the server's own stored data has damage that could not be copied. Read the warning |
| 64 | The command was typed wrong. The message shows an example |

## 8. Without Docker

When the server runs from the source folder without Docker, the commands are the same without `docker exec itsyncs` in front, and they work on ordinary folders:

```sh
itsyncs backup --to /mnt/usb-disk/itsyncs/monday.tar
itsyncs verify --from /mnt/usb-disk/itsyncs/monday.tar
itsyncs restore --from /mnt/usb-disk/itsyncs/monday.tar --to /var/lib/itsyncs --replace
itsyncs export --to /home/me/my-notes
```

`itsyncs` stands for `node packages/server-app/dist/src/cli.js`, with the same `ITSYNCS_...` settings as the server. Stop the server before a restore.

To update such a server: make a backup, stop the server, then run `git pull`, `npm ci` and `npm run admin:build` in the folder with the source, and start the server again the way you started it before. The admin page shows these steps under **How to update**.

## 9. What is not there yet

- A button for all this on the admin page, and the time of the last backup there. The commands above are the way.
- A built-in schedule. Use the system's scheduler, as shown above.
- Removing old history to free space. Today the server keeps everything.
- Encrypting a backup file. Keep backups on an encrypted disk, or put them into restic, which encrypts.
- A backup command for Windows. The command of section 1 is for Linux.
