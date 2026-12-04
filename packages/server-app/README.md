# ItSyncs server

This is the server's package. **To install and run the server, use the guides:** [Install ItSyncs with Docker](../../docs/INSTALL-DOCKER.md), and [the list of all guides](../../docs/README.md). The guides are the place where each thing is said in full: [sign-in](../../docs/SIGN-IN.md), [settings](../../docs/SETTINGS.md), [health and logs](../../docs/SERVER-HEALTH.md), [commands](../../docs/COMMANDS.md), [backup and updates](../../docs/BACKUP-AND-UPDATES.md).

The rest of this page is the package's own notes, for people who work on the server. Without Docker, see [the end](#without-docker).

> **This is an early version.** Keep another copy of your notes, and make backups of the server.

## 1. Start

The image is built from [`docker/Dockerfile`](docker/Dockerfile). From the top folder of the source:

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d
docker exec itsyncs itsyncs status
```

`status` should show `"phase": "serving"`, with no files yet. If the server does not start, `docker logs itsyncs` says why in one line.

## 2. Open the admin page

Open your own address, such as `https://notes.example.com`, in a browser. The page asks for a setup code. The server printed it in its log when it started, and this shows it again:

```sh
docker exec itsyncs setup-code
```

How to sign in, and how to get back in without the password, the phone or the recovery codes, is in one place: [Sign in to the admin page](../../docs/SIGN-IN.md). It covers the password, recovery codes, the authenticator app, passkeys, "Forgot password?" and the code from the server (`docker exec itsyncs reset-code`).

What that guide does not say, for whoever works on the server:

- The password is asked for over HTTPS alone, and over plain HTTP only in a browser on the server's own machine (`http://localhost:8080`). On the server's own machine passkeys work at `http://localhost:<port>`, and those are passkeys of their own.
- Until there is an admin, no device joins or syncs. A paired device keeps its changes, shows "Set up the server first", and sends them afterwards.
- Wrong tries make an address wait, up to 15 minutes, whether it tries the password, a recovery code or a code from the server. The log has a line for each: `admin-password-refused`, `admin-recovery-refused`, `admin-server-code-refused`. With `ITSYNCS_LOG_ADDRESSES=yes` the lines name the address too. Behind a proxy that sends no `X-Forwarded-For`, everybody has the proxy's address, so a stranger can make you wait too.
- After a new password by a recovery code or a code from the server, the log says `admin-password-reset`, every browser is signed out, and the page keeps an alert. Devices sync the whole time.
- A server that had an admin before there were recovery codes shows the step for them at the next sign-in.
- Only somebody who can run commands on the server's machine can make a code from the server. That is the same person who could read the data folder.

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

Every setting, with its default and an example, is in one place: [Settings of the server](../../docs/SETTINGS.md). `tools/docs/check.mjs` fails when that page misses a setting that `src/config.ts` reads.

What that guide does not say, for whoever works on the server:

- The names are in `KNOWN` in `src/config.ts`. A setting the server does not know stops it at the start with exit code 64. The earlier form of each name is still read, with one line in the log that names the new one (`settingWarnings`).
- `ITSYNCS_RUNS_IN` is set by the image (`docker/Dockerfile`) and by the try (`tools/try/server.mjs`). The commands the admin page shows come from it (`src/how-it-runs.ts`).
- For tests only: `ITSYNCS_UPDATE_CHECK_TEST_URL` names a stand-in for GitHub. The server takes it only when it is a plain HTTP address on `127.0.0.1`, so it cannot point the check at another computer.
- Plain HTTP is refused unless it comes from this machine itself, or from a trusted proxy that sends `X-Forwarded-Proto: https`. On the request that opens the live connection, `wss` from a trusted proxy counts as `https` (`src/http/origin.ts`).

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
