# ItSyncs server

This guide takes you from nothing to two devices that sync, with a backup. It uses Docker Compose. Without Docker, see [the end](#without-docker).

> **This is an early version.** Keep another copy of your notes, and make backups of the server: section 4 says how.

## What you need

- A computer that is always on, with Docker and Docker Compose, and some free disk space. The data must be on a local disk, not on a network share.
- A name that points to it, such as `notes.example.com`, with ports 80 and 443 reachable. Devices only talk to the server over HTTPS. If you use Tailscale or your own proxy instead, remove the `caddy` part of the compose file and send your proxy's traffic to port 8080.

## 1. Start

Get the source, then change two lines:

1. In `packages/server-app/docker/Caddyfile`, replace `notes.example.com` with your own name.
2. In `packages/server-app/docker/compose.yaml`, replace it in `ITSYNCS_PUBLIC_URL` too.

Then, from the top folder of the source:

```sh
docker compose -f packages/server-app/docker/compose.yaml up -d --build
docker exec itsyncs itsyncs status
```

`status` should show `"phase": "serving"`, with no files yet. If the server does not start, `docker logs itsyncs` says why in one line.

## 2. Open the admin page

Open your own address, such as `https://notes.example.com`, in a browser. The page asks for a setup code. The server printed it in its log when it started, and this shows it again:

```sh
docker exec itsyncs setup-code
```

The code works for 30 minutes. After that, restart the server, and it prints a new one. Then choose a password of at least 12 characters. Whoever has it can read every note on the server.

The page shows your devices, what waits for you and the history of each file, and it makes the codes of the next step. What it cannot do yet it says itself.

- The password is asked for over HTTPS alone, and over plain HTTP only in a browser on the server's own machine (`http://localhost:8080`).
- Until there is an admin, no device joins or syncs. A paired device keeps its changes, shows "Set up the server first", and sends them afterwards.
- Wrong tries make an address wait, up to 15 minutes, whether it tries the password, a recovery code or a code from the server. The log has a line for each: `admin-password-refused`, `admin-recovery-refused`, `admin-server-code-refused`. With `ITSYNCS_LOG_ADDRESSES=yes` the lines name the address too. Behind a proxy that sends no `X-Forwarded-For`, everybody has the proxy's address, so a stranger can make you wait too.

### Recovery codes

Right after the password, the page shows 10 recovery codes. Copy, download or print them, and type one back so the page knows you have them. Keep them where you find them without this server.

A recovery code stands in for a forgotten password, once. Under **Settings** the page says how many are left, and makes a new set. A new set ends the old one. A server that had an admin before there were recovery codes shows this step at the next sign-in.

### The authenticator app

Under **Settings**, **Sign-in**, you can set up an authenticator app (any app that shows 6-digit codes that change every 30 seconds). The page shows a QR code, a link for an app on the same device, and a key to type. The app is on once you typed its first code. From then on, signing in asks for the password and then for the app's code. **Alerts** says when it was turned on, off or replaced.

- The codes depend on the time. The server's clock and the phone's clock must be right to within half a minute. When a code would be right at another time, the page says so and shows the server's clock.
- Without the phone: after the password choose **I can't use my authenticator app** and type a recovery code. That code is used up. The page then asks whether to set the app up again or to turn it off.
- Turning it off, or moving to another phone, asks for the app's code or a recovery code.

### Passkeys

Under **Settings**, **Sign-in**, you can add passkeys. A passkey signs in alone: on the sign-in page press **Sign in with a passkey**, and your device asks for your fingerprint, face, PIN or screen lock. No password and no code is typed. The password keeps working, and a passkey is never the only way in.

- A passkey belongs to the address in `ITSYNCS_PUBLIC_URL`, which must start with `https` and be a name, not a number. If that address changes, the passkeys stop working: sign in with the password, remove them, and add new ones. On the server's own machine passkeys work at `http://localhost:<port>`, and those are passkeys of their own.
- Where a passkey cannot work, the page shows no button for it and says why.
- Adding or removing a passkey asks for the password again when it was given more than 5 minutes ago, and for the authenticator app's code when that is on.
- The password is forgotten: sign in with a passkey and choose **Set a new password with a passkey** under **Settings**.
- The passkey is lost: sign in with the password and remove it. Removing the last one is fine.
- **Alerts** says when a passkey was added or removed, and when one was refused because a copy of it may be in use.
- Not tried yet with real phones, security keys, Safari or Firefox: only with Chrome and a passkey made in software.

### Forgot the password?

On the sign-in page, choose **Forgot password?**. Type one of your recovery codes and a new password. That code is used up. With the authenticator app on, the page asks for the app's code too: a recovery code stands in for one thing that is lost, not for two.

If the recovery codes are lost too, ask the server itself for a code. It keeps running:

```sh
docker exec itsyncs reset-code
```

The code works once, for 15 minutes. On the sign-in page choose **Forgot password?**, then **I have a code from the server**, and type the code and a new password. The page then shows 10 new recovery codes. The old ones stop working. An authenticator app that was on is turned off, and every passkey is removed.

Either way:

- Devices sync the whole time. Paired devices, notes and history are not touched.
- Every browser is signed out, and the page keeps an alert: "The admin password was reset", with the date.
- The log says `admin-password-reset`.

Only somebody who can run commands on the server's machine can make a code. That is the same person who could read the data folder.

### The admin's data is gone or damaged

This is only for a `db/admin.sqlite` that is missing or cannot be read. The server then runs on without its page, devices sync, and the log says `admin-data-missing` or `admin-data-unusable`. First try to put the file back from a backup. With no backup:

1. Stop the server, and delete `db/admin.sqlite` from the data folder if it is still there.
2. Start it once with `ITSYNCS_RESET_ADMIN=yes`. It prints a new setup code.
3. Choose the new password in the page. Until then no device syncs, and none loses anything.
4. Take the setting away again.

Notes, history and devices are not touched. Names you gave to devices, dismissed alerts and the recovery codes are lost. With only one of the two, the file gone or the setting, nothing is reset. This is so that nobody who can delete a file and read the log becomes the admin. A server that was used before it had an admin page needs the setting once as well.

### Without a page

To run the server from the command line alone, set `ITSYNCS_WITHOUT_ADMIN=yes`. Devices then sync with no admin, and the log and `status` say so. Whoever can reach the setup code can still become the admin, so finish the first start if you can.

## 3. Pair your devices

In the page, choose "Add a device". Or use the command line:

Make a code on the server, once for each device:

```sh
docker exec itsyncs itsyncs pair --vault notes --device "my phone"
```

You get a link and a short code. Open the link on the device, or type the server's address and the short code there. A code works once and for 10 minutes.

See your devices, and remove one you lost. It is cut off at once:

```sh
docker exec itsyncs itsyncs devices
docker exec itsyncs itsyncs remove-device --device <id>
```

## 4. Back up

The server backs itself up while it runs: `docker exec itsyncs itsyncs backup` makes one file that holds everything, with nothing stopped.
How to get that file off the machine, check it, bring it back, export your notes and update the server is in [docs/BACKUP-AND-UPDATES.md](../../docs/BACKUP-AND-UPDATES.md).

## When something needs you

```sh
docker exec itsyncs itsyncs attention
```

| You see                              | It means                                                                                       | What to do                                                                                                                      |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| something under `holds`              | More than 20 files were deleted within 24 hours, so this delete waits. The file is still there | `action accept-hold --vault notes --target <holdId>` deletes it. `action restore-hold --vault notes --target <holdId>` keeps it |
| something under `findings`           | A file in the data folder is missing, unreadable or not as it should be. Nothing was deleted   | `action use-disk-version --vault notes --target <findingId>` takes the file as it is on the disk, where that is possible        |
| `quota`                              | The disk is nearly full. Devices keep their changes and wait                                   | Free some space. Devices go on by themselves                                                                                    |
| `upload-refused`                     | A device sends more at once than there is room for                                             | Usually nothing: it tries again. If it repeats, look at the free space and at that device                                       |
| `content-damaged`, `content-missing` | Stored content on the disk is broken                                                           | Check the disk, then bring back a backup                                                                                        |
| `restore-detected`                   | The database is older than what devices were already given                                     | Look at `devices`, then `action confirm-device-list`                                                                            |
| `same-name-renamed`                  | After an update, two files counted as one name. Both are kept, and the newer got another name  | Nothing. The line names both files. Rename either as you like                                                                   |
| `same-name-waiting`                  | The same, but the server could not rename the file yet. Both files are kept as they are        | Nothing: the server tries again at its next start. You can also rename one of the two yourself                                  |
| `name-not-on-server-disk`            | The computer the server runs on cannot hold a file of this name (Windows and `CON.md`)         | Nothing. The file is safe and syncs. Only its plain copy in the data folder is left out                                         |
| `name-refused`                       | A file has a name no device takes (nothing visible in it). It is kept on the server            | Rename it on the device that has it                                                                                             |

Each `action` is run as `docker exec itsyncs itsyncs action ...`.

## If it will not start

The server never starts on data it does not understand, and never changes such data.

| Message                               | Exit code | What to do                                                                                  |
| ------------------------------------- | --------- | ------------------------------------------------------------------------------------------- |
| `another itsyncs already uses ...`    | 75        | Two servers have the same data folder. Stop one                                             |
| `... written by a newer version ...`  | 78        | Use the newer version again, or bring back a backup from before the change                  |
| `the journal is missing or empty ...` | 78        | The folder `db` is gone while notes are there. Bring back a backup. The notes are untouched |
| `the journal's database is damaged`   | 78        | Check the disk, then bring back a backup                                                    |
| `... cannot be used (EACCES)`         | 78        | The data folder must belong to user 10001                                                   |

## What is in the data folder

| Folder            | Holds                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `vaults`          | Your notes as plain files. You may read them, and edit them: the server takes changes in at its next start |
| `blobs`           | Every version of every file, and uploads in progress. An upload nobody finishes goes after 7 days          |
| `db`              | The journal, paired devices (only as hashes), pairing codes, deletes counted, alerts and the secret        |
| `db/admin.sqlite` | The admin's account (hashes of password and codes, the authenticator's key, passkeys), sessions, settings  |
| `evidence`        | What devices were last given, so that an older database is noticed                                         |

## Settings

Set them under `environment` in the compose file.

| Variable                   | Default                     | Purpose                                                                                                        |
| -------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `ITSYNCS_DATA_DIR`         | `/data`                     | The data folder                                                                                                |
| `ITSYNCS_LISTEN`           | `0.0.0.0:8080`              | Address and port                                                                                               |
| `ITSYNCS_LOG_LEVEL`        | `info`                      | `error`, `warn`, `info` or `debug`                                                                             |
| `ITSYNCS_CONTROL_SOCKET`   | `/run/itsyncs/control.sock` | Local socket for the commands                                                                                  |
| `ITSYNCS_VAULTS`           | `notes`                     | The vaults served, separated by commas                                                                         |
| `ITSYNCS_TRUSTED_PROXIES`  | none                        | Addresses or ranges whose `X-Forwarded-*` headers are believed                                                 |
| `ITSYNCS_ALLOWED_HOSTS`    | any                         | Host names answered                                                                                            |
| `ITSYNCS_ALLOW_PLAIN_HTTP` | `no`                        | `yes` takes plain HTTP from the network. For a trial on a private network only                                 |
| `ITSYNCS_TEST_SERVER`      | `no`                        | `yes` says to devices that this server is for tests only                                                       |
| `ITSYNCS_PUBLIC_URL`       | none                        | The address of the server, for the pairing link. It may have a path, such as `https://home.example.com/notes/` |
| `ITSYNCS_WITHOUT_ADMIN`    | `no`                        | `yes` lets devices sync while there is no admin                                                                |
| `ITSYNCS_RESET_ADMIN`      | `no`                        | `yes` allows a new first start when `db/admin.sqlite` is gone                                                  |
| `ITSYNCS_LOG_ADDRESSES`    | `no`                        | `yes` names addresses in the log lines about the admin's account                                               |
| `ITSYNCS_WEB_DIR`          | beside the program          | The folder with the admin page's files                                                                         |

Plain HTTP is refused unless it comes from this machine itself, or from a trusted proxy that sends `X-Forwarded-Proto: https`.

## Without Docker

With Node.js 24.19 or newer:

```sh
npm ci && npm run admin:build
export ITSYNCS_DATA_DIR="$HOME/itsyncs-data"
export ITSYNCS_CONTROL_SOCKET="$HOME/itsyncs-run/control.sock"
export ITSYNCS_LISTEN=127.0.0.1:8080
node packages/server-app/dist/src/cli.js serve
```

In a second terminal, with the same settings:

```sh
node packages/server-app/dist/src/cli.js pair --vault notes --server http://127.0.0.1:8080
```

The other commands work the same way, such as `setup-code` for the first start and `reset-code` when the password and the recovery codes are lost.

Press Ctrl+C to stop it. It finishes what it is writing first. Pulling the plug is safe too: at the next start it puts right whatever was interrupted.
