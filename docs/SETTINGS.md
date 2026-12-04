# Settings of the server

The server reads its settings when it starts. With Docker they are lines under `environment:` in `compose.yaml`. After a change, run:

```sh
docker compose up -d
```

A setting the server does not know stops it at the start, and the log names it. So a typing mistake cannot go unnoticed.

Most people set one line, `ITSYNCS_PUBLIC_URL`, and leave the rest. `compose.yaml` needs none of the settings about new versions: the check for a newer version is on by itself, and the image says by itself that it runs in Docker.

## The lines of `compose.yaml`

| Line | What it is for |
| --- | --- |
| `image: ghcr.io/raiz-toff/itsyncs:latest` | Which version of the server runs: [One version, until you choose another](INSTALL-DOCKER.md#one-version-until-you-choose-another) |
| `ITSYNCS_PUBLIC_URL` | The HTTPS address of the server. The one line you must fill in |
| `ITSYNCS_TRUSTED_PROXIES` | From where the server believes that a request came over HTTPS. Leave it, unless your HTTPS program runs in a container of its own: [HTTPS for the server](HTTPS.md) |
| `127.0.0.1:8080:8080` | Where this computer offers the server: [Another port](INSTALL-DOCKER.md#another-port) |
| `itsyncs-data:/data` | Where the data is kept: [The data in a folder of your choice](INSTALL-DOCKER.md#the-data-in-a-folder-of-your-choice) |

## Every setting

### The address

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `ITSYNCS_PUBLIC_URL` | The address your devices and your browser use. The admin page shows it, the link in a connect code is made from it, and passkeys belong to it. It may have a path at its end | none | `https://my-server.my-net.ts.net` |
| `ITSYNCS_TRUSTED_PROXIES` | Addresses or ranges of the HTTPS program in front of the server. Only from these the server believes the header `X-Forwarded-Proto: https` and the visitor's address. Separate several with commas | none | `172.30.77.1` |
| `ITSYNCS_ALLOWED_HOSTS` | Host names the server answers to, separated by commas. A request for another name is refused. Empty means every name | every name | `my-server.my-net.ts.net` |
| `ITSYNCS_ALLOW_PLAIN_HTTP` | `yes` lets devices sync over plain HTTP from the network. Notes and tokens then cross the network unencrypted, and the admin page still takes no password over plain HTTP. For a short trial on a network you control, never for real notes | `no` | `yes` |

### Where things are

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `ITSYNCS_DATA_DIR` | The folder with everything the server keeps. In Docker, leave it and change the volume line instead | `/data` | `/var/lib/itsyncs` |
| `ITSYNCS_LISTEN` | The address and port the server listens on. In Docker, leave it and change the port line instead | `0.0.0.0:8080` | `127.0.0.1:8080` |
| `ITSYNCS_CONTROL_SOCKET` | The local socket through which the commands talk to the running server | `/run/itsyncs/control.sock` | `/srv/itsyncs/control.sock` |
| `ITSYNCS_WEB_DIR` | The folder with the files of the admin page | beside the program | `/opt/itsyncs/web` |

### The vault and the admin

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `ITSYNCS_VAULTS` | The names of the vaults the server serves. The guides are written for the one vault `notes`. Leave it | `notes` | `notes` |
| `ITSYNCS_WITHOUT_ADMIN` | `yes` lets devices sync while nobody has finished the first setup. For a server used from the command line alone. Whoever reaches the setup code can still become the admin | `no` | `yes` |
| `ITSYNCS_RESET_ADMIN` | `yes` allows a new first setup when the admin page's data is gone. Use it for one start only: [The admin's data is gone or damaged](SERVER-HEALTH.md#the-admins-data-is-gone-or-damaged) | `no` | `yes` |
| `ITSYNCS_TEST_SERVER` | `yes` tells every device that connects that this server is for tests and holds no real notes | `no` | `yes` |

### New versions

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `ITSYNCS_UPDATE_CHECK` | `no`: the server asks GitHub nothing about newer versions, and the admin page cannot turn the check on. `yes`: the switch under **Settings**, **New versions** decides. [New versions](BACKUP-AND-UPDATES.md#new-versions) says what is asked | `yes` | `no` |
| `ITSYNCS_RUNS_IN` | How the server was started: `docker`, `try` or `direct`. The admin page shows the commands that fit it, for example under **How to update**. The image sets `docker` by itself and the developer's try sets `try`, so you do not set it | `direct` | `docker` |

### The log

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `ITSYNCS_LOG_LEVEL` | How much the log says: `error`, `warn`, `info` or `debug` | `info` | `debug` |
| `ITSYNCS_LOG_ADDRESSES` | `yes` adds the visitor's address to the log lines about sign-in | `no` | `yes` |

## Rules for the values

- `yes` and `no` are the only values of a yes-or-no setting. `ITSYNCS_UPDATE_CHECK` also takes `on` and `off`.
- `ITSYNCS_PUBLIC_URL` must start with `https://` or `http://`. Write it with no slash at its end.
- `ITSYNCS_TRUSTED_PROXIES` takes IP addresses and ranges such as `172.30.77.0/24`, not names.
- A wrong value stops the server at the start, and the log says which setting it is.

## For tests only

`ITSYNCS_UPDATE_CHECK_TEST_URL` names a stand-in for GitHub in the tests of the product. The server takes it only when it is a plain HTTP address on `127.0.0.1`, so it cannot point the check at another computer. Do not set it.

## Without Docker

The settings are variables of the environment, with the same names. [Commands](COMMANDS.md#without-docker) shows a start without Docker.
