# Commands

The server has one program, `itsyncs`, with a command for each job. With Docker, the program is inside the container, so you put `docker exec itsyncs` in front:

```sh
docker exec itsyncs itsyncs status
```

Run the commands on the server's computer. The server must be running, except for `verify`, `restore` and `data-version`.

Two commands have a short form, without the second `itsyncs`: `docker exec itsyncs setup-code` and `docker exec itsyncs reset-code`.

## See how the server is

| Command | What it does | Example |
| --- | --- | --- |
| `status` | Shows whether the server syncs, and what the vault holds | `docker exec itsyncs itsyncs status` |
| `attention` | Shows what waits for you: paused deletes, files to look at, alerts | `docker exec itsyncs itsyncs attention` |
| `health` | Asks the running server whether it is up. It prints nothing: the exit code is 0 when it is up, and 1 when it is not. Docker runs this command for `(healthy)` | `docker exec itsyncs itsyncs health` |
| `data-version` | Shows the version of the data folder, and what this server writes | `docker exec itsyncs itsyncs data-version` |

What the answers mean: [Health and logs](SERVER-HEALTH.md).

## Devices

| Command | What it does | Example |
| --- | --- | --- |
| `pair` | Makes a code to connect one device. It works once, for 10 minutes. `--device` gives the device a name | `docker exec itsyncs itsyncs pair --vault notes --device "my phone"` |
| `devices` | Lists the connected devices, with the id of each | `docker exec itsyncs itsyncs devices` |
| `remove-device` | Ends a device's connection at once. Take the id from `devices` | `docker exec itsyncs itsyncs remove-device --device <id>` |
| `exchange` | Uses a code as a device would, and prints the device's token. For tests and scripts, not for everyday use | `docker exec itsyncs itsyncs exchange --server http://127.0.0.1:8080 --code <code> --device "test"` |

More: [Connect a device](CONNECT-A-DEVICE.md), [Your devices](DEVICES.md).

## The admin's account

| Command | What it does | Example |
| --- | --- | --- |
| `setup-code` | Shows the code of the first setup again, while the setup is not finished | `docker exec itsyncs setup-code` |
| `reset-code` | Makes a code that lets you choose a new password on the admin page, when the password and the recovery codes are lost. It works once, for 15 minutes | `docker exec itsyncs reset-code` |

More: [Sign in to the admin page](SIGN-IN.md#you-lost-everything).

## Backup, restore and export

| Command | What it does | Example |
| --- | --- | --- |
| `backup` | Writes a backup of everything into one file, while the server runs | `docker exec itsyncs itsyncs backup --to /data/backups/monday.tar` |
| `verify` | Reads a whole backup and checks every file in it. It changes nothing | `docker exec itsyncs itsyncs verify --from /data/backups/monday.tar` |
| `restore` | Brings a backup back into a data folder. The server must be stopped. `--replace` moves what is there aside | See [Bring a backup back](BACKUP-AND-UPDATES.md#3-bring-a-backup-back) |
| `export` | Writes the vault as ordinary files. `--history` adds every older version | `docker exec itsyncs itsyncs export --to /data/exports/my-notes` |

Use these through the guide, which has the whole way for each, with the commands that move the files out of the container: [Backup, restore, export and updates](BACKUP-AND-UPDATES.md). The guide also lists [their answers](BACKUP-AND-UPDATES.md#7-what-the-answers-mean) and [exit codes](BACKUP-AND-UPDATES.md#exit-codes-for-scripts).

## Decisions

`action` does what the buttons under **Decisions** on the admin page do. The admin page is the easier way.

| Command | What it does | Example |
| --- | --- | --- |
| `action accept-hold` | Deletes the files of a paused delete. Take the id from `attention` | `docker exec itsyncs itsyncs action accept-hold --vault notes --target <holdId>` |
| `action restore-hold` | Keeps the files of a paused delete | `docker exec itsyncs itsyncs action restore-hold --vault notes --target <holdId>` |
| `action use-disk-version` | Takes a file as it is in the server folder, after somebody changed it there by hand | `docker exec itsyncs itsyncs action use-disk-version --vault notes --target <findingId>` |
| `action confirm-restore` and `action confirm-device-list` | Let sync go on after a backup was brought back | See [After the restore](BACKUP-AND-UPDATES.md#after-the-restore-your-devices) |

## The server itself

| Command | What it does | Example |
| --- | --- | --- |
| `serve` | Runs the server. The container does this by itself | `docker compose up -d` |

## Without Docker

The server also runs from the source, with [Node.js](https://nodejs.org) 24.19 or newer. The commands are the same, without `docker exec itsyncs` in front. `itsyncs` then stands for `node packages/server-app/dist/src/cli.js`.

```sh
npm ci && npm run admin:build
export ITSYNCS_DATA_DIR="$HOME/itsyncs-data"
export ITSYNCS_CONTROL_SOCKET="$HOME/itsyncs-run/control.sock"
export ITSYNCS_LISTEN=127.0.0.1:8080
mkdir -p "$HOME/itsyncs-data" "$HOME/itsyncs-run"
node packages/server-app/dist/src/cli.js serve
```

In a second terminal, with the same three `export` lines:

```sh
node packages/server-app/dist/src/cli.js setup-code
node packages/server-app/dist/src/cli.js pair --vault notes --server http://127.0.0.1:8080
```

Press Ctrl+C to stop the server. It finishes what it is writing first. Devices need an HTTPS address here too: [HTTPS for the server](HTTPS.md).

A wrong command prints the list of all commands, and ends with the code 64.
