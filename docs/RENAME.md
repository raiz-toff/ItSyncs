# Obsidockd is now ItSyncs

The product has a new name: **ItSyncs**. Your notes, their history and your devices stay as they
are. This page is for you if you used it before, under the name Obsidockd. Read it once before you
update. A new install needs none of it.

Until now you built the server from the source. From this version on, `compose.yaml` downloads the
published server instead, so the steps below build nothing. To keep building from the source, add
`-f compose.yaml -f compose.build.yaml` to every `docker compose` command below, and use
`itsyncs:local` in place of `ghcr.io/raiz-toff/itsyncs` in step 7.

What changes for you, in short:

| Where | Before | Now | What you do |
|---|---|---|---|
| The server in Docker | container `obsidockd`, volume `obsidockd_obsidockd-data` | container `itsyncs`, volume `itsyncs_itsyncs-data` | Copy the data once: [The server in Docker](#the-server-in-docker). |
| Settings in `compose.yaml` | `OBSIDOCKD_PUBLIC_URL` and the others | `ITSYNCS_PUBLIC_URL` and the others | Nothing at once. The old names still work for now. [Settings](#settings). |
| Commands | `docker exec obsidockd setup-code`, `obsidockd status` | `docker exec itsyncs setup-code`, `itsyncs status` | Use the new names. |
| The admin page | | | Sign in once more. [The admin page](#the-admin-page). |
| The plugin | "Sync prototype", folder `.obsidian/plugins/obsidockd-lab-sync` | "ItSyncs", folder `.obsidian/plugins/itsyncs` | Turn the new plugin on and the old one off. [The plugin](#the-plugin). |
| A test vault's note | `OBSIDOCKD-TEST-VAULT.md` | `ITSYNCS-TEST-VAULT.md` | Rename the note. [Test vaults](#test-vaults). |

## The server in Docker

The new version runs in a container named `itsyncs` and keeps its data in a volume named
`itsyncs_itsyncs-data`. Your data is in the old volume, `obsidockd_obsidockd-data`. You copy it into
the new volume once. The old volume stays as it is, so you can go back.

The copy needs as much free disk space as your data. To see how much that is:
`docker system df -v | grep obsidockd_obsidockd-data`. Too little space? Read
[Without a copy](#without-a-copy) instead.

Do these steps in the folder of the source, the one with `compose.yaml` in it.

1. **Make a backup**, as [Back up](BACKUP-AND-UPDATES.md#1-back-up) says.

2. **Stop the old server.** Do this before you get the new version, because only the old files know
   the old names:

   ```sh
   docker compose down
   ```

3. **Keep your settings and the version.** You changed `compose.yaml` when you wrote your address
   into it. Keep a copy, write down which version you have, then put the file back as it came:

   ```sh
   cp compose.yaml compose-before-itsyncs.yaml
   git rev-parse HEAD > version-before-itsyncs.txt
   git checkout compose.yaml
   ```

4. **Get the new version:**

   <!-- TODO before the release: if the repository moved, say here: git remote set-url origin <new address> -->

   ```sh
   git pull
   ```

5. **Write your address again.** Open `compose.yaml` (for example `nano compose.yaml`) and write your
   address after `ITSYNCS_PUBLIC_URL`, as it was after `OBSIDOCKD_PUBLIC_URL` in
   `compose-before-itsyncs.yaml`. If you changed anything else there (the port, a folder of your
   own), change it here too.

6. **Get the new server, without starting it:**

   ```sh
   docker compose up --no-start
   ```

   This also makes the new, empty volume.

7. **Copy the data into the new volume.** This is one command. It copies nothing if the new volume
   holds anything already:

   ```sh
   docker run --rm -v obsidockd_obsidockd-data:/from:ro -v itsyncs_itsyncs-data:/data --entrypoint sh ghcr.io/raiz-toff/itsyncs -c 'if [ -n "$(ls -A /data)" ]; then echo "The new volume is not empty. Nothing was copied."; exit 1; fi; cp -a /from/. /data/ && echo "Copied."'
   ```

   It says `Copied.` when it is done.

8. **Start the new server:**

   ```sh
   docker compose up -d
   docker compose logs
   ```

   The log ends with `ItSyncs runs.` and your address. Your devices connect again by themselves.

9. **Check it.** `docker exec itsyncs itsyncs devices` lists your devices, as before.

When the new server has run well for a few days, you can remove the old volume and the old image:

```sh
docker volume rm obsidockd_obsidockd-data
docker image rm obsidockd:local
rm compose-before-itsyncs.yaml version-before-itsyncs.txt
```

### If you keep your data in a folder of your own

If your `compose.yaml` had `/your/folder:/data` in place of `obsidockd-data:/data`, there is no
volume to copy. Do steps 1 to 5, write `/your/folder:/data` in place of `itsyncs-data:/data` in the
new `compose.yaml`, and start with `docker compose up -d`.

### Without a copy

The new server can also use the old volume as it is. Do steps 1 to 5. Then, at the end of
`compose.yaml`, write the volume like this:

```yaml
volumes:
  itsyncs-data:
    name: obsidockd_obsidockd-data
    external: true
```

and start with `docker compose up -d`. Keep these lines in `compose.yaml` for as long as you
use that volume.

### If you started the new server before the copy

Then it made a new, empty server in the new volume, and your devices could not connect to it. Your
data is still in the old volume. Stop the new server, remove the new volume, and copy again:

```sh
docker compose down
docker volume rm itsyncs_itsyncs-data
```

Then do steps 6 to 9.

### Going back

After a copy, the old volume is unchanged, so the old version still starts on it:

```sh
docker compose down
git checkout compose.yaml
git checkout $(cat version-before-itsyncs.txt)
cp compose-before-itsyncs.yaml compose.yaml
docker compose up -d --build
```

The old volume does not hold what changed while the new version ran. Your devices see a server
that went back in time, as after a restore: read
[After the restore: your devices](BACKUP-AND-UPDATES.md#after-the-restore-your-devices). A device you
connected while the new version ran must be connected again.

## Settings

Every setting has a new name: `OBSIDOCKD_` became `ITSYNCS_`, for example `ITSYNCS_PUBLIC_URL`,
`ITSYNCS_TRUSTED_PROXIES`, `ITSYNCS_DATA_DIR`.

The old names still work in this version. For each old name, the log says once, at the start:

```
OBSIDOCKD_PUBLIC_URL is the old name; use ITSYNCS_PUBLIC_URL.
```

When both names are set, the new name wins, and the log says that the old one is not used. Change
the names when you can. A later version will read the new names only.

## The admin page

The page now has the name ItSyncs, and its sign-in cookie has a new name. So the page asks for your
password (and your authenticator code) once more. Nothing else changes.

Your authenticator app still shows the entry as "Obsidockd". Its codes still work. Most apps let you
rename the entry, if you like.

Backups now have names like `itsyncs-backup-2026-12-03T05-24-47Z.tar`. Older backups keep their
names, and they still restore. If a script of yours removes old backups by their name, let it look
for both names.

## The plugin

The plugin has the new id `itsyncs`, so Obsidian sees it as a new plugin, in its own folder
`.obsidian/plugins/itsyncs`. Do this on each device:

1. Put the new plugin into the vault, as [Install the plugin](INSTALL-PLUGIN.md) says.
2. In Obsidian, go to Settings, **Community plugins**. Turn on **ItSyncs**.
3. ItSyncs takes over the connection of the old plugin. It says so once: "ItSyncs is connected". The
   device stays connected to your server, and nothing needs to sync again.
4. Turn off **Sync prototype**, the old plugin, and remove it.

ItSyncs copies what the old plugin kept on this device: the connection, your preferences, the
activity and the log. It never changes or deletes anything of the old plugin, and it copies only
once. While the old plugin is still turned on, ItSyncs does not sync, and it tells you why.

If you have a CSS snippet for the plugin: its classes now begin with `itsyncs-` in place of
`obsidockd-`.

## Test vaults

A test vault is now marked by the note `ITSYNCS-TEST-VAULT.md`. Rename `OBSIDOCKD-TEST-VAULT.md` to
that name. Its first line stays `I am a test vault`.

This version still accepts the old note. The next version accepts the new note only.

## What stays the same

- Your notes, their history, your devices and the admin's account.
- The files inside the data folder. They keep their names, such as `db/obsidockd.sqlite`, so that an
  older version still starts on them if you go back.
- The address of your server and its HTTPS setup.
