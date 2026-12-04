# Install ItSyncs with Docker

This guide puts the ItSyncs server on a computer of yours that is always on: a small PC, a Raspberry Pi, a NAS. Your devices then sync their Obsidian notes through it.

It takes about 5 minutes when Docker is installed. Do the steps in order.

> **This is an early version. Keep a backup of your notes.**
> There is no end-to-end encryption: whoever runs the server, or has a backup of it, can read every note. [The security model](SECURITY-MODEL.md) says what is protected and what is not.

On this page:

- [What you need](#what-you-need)
- [Install](#install)
- [Choices before the first start](#choices-before-the-first-start)
- [Update to a new version](#update-to-a-new-version)
- [Stop, and remove](#stop-and-remove)

## What you need

- A computer that is always on, with Linux and [Docker](https://docs.docker.com/engine/install/). It may have an Intel or AMD processor, or a 64-bit ARM one (a Raspberry Pi 4 or 5 with a 64-bit system, many NAS boxes). A 32-bit system does not work.
- A terminal on that computer. On a NAS, that is usually SSH: the manual of the NAS says how to turn it on, and how to install Docker.
- Free space on a disk inside that computer: about 400 MB for the server itself, and at least three times the size of your notes. [Disk space](DISK-SPACE.md) says why. A network share does not work for the data.
- An HTTPS address for the server. Obsidian on a phone talks to nothing else. Step 2 gets you one in two minutes.

You do not need the source, Git or Node.js. Docker downloads the server by itself.

To see that Docker is ready, run `docker compose version`. It answers with a version number that starts with 2 or more. If it answers that `compose` is not a command, your Docker is too old or has no compose plugin: [install Docker](https://docs.docker.com/engine/install/) as its own guide says.

**If a command answers `permission denied`,** put `sudo` in front of it and run it again, for example `sudo docker compose up -d`. On many systems `docker` and `tailscale` need that.

## Install

### 1. Get the file `compose.yaml`

Make a folder for the server, and download one file into it:

```sh
mkdir itsyncs
cd itsyncs
curl -fsSLO https://raw.githubusercontent.com/raiz-toff/ItSyncs/main/compose.yaml
```

Run every command of the guides in this folder.

No `curl`? Open [`compose.yaml`](../compose.yaml) in a browser, copy its text, and save it as `compose.yaml` in the folder.

### 2. Get an HTTPS address

The easiest way is [Tailscale](https://tailscale.com). It is free for personal use, and it opens no port to the internet: only your own devices reach the server.

1. Install Tailscale on this computer and on every device with notes. Sign in to the same account on all of them.
2. On this computer, run:

   ```sh
   tailscale serve --bg 8080
   ```

   It shows your address, such as `https://my-server.my-net.ts.net`. Write it down. Tailscale may ask you once to turn on HTTPS.

Nothing listens on port 8080 yet, and that is fine: step 4 starts the server. If Tailscale warns about it, or the address shows an error page for now, go on.

Do you have a domain and a reverse proxy already? See [HTTPS for the server](HTTPS.md).

### 3. Write the address into `compose.yaml`

Open the file in a text editor, for example with `nano compose.yaml`. Any text editor works. Find this line:

```yaml
ITSYNCS_PUBLIC_URL: ""
```

Put your address between the quotes, with no slash at its end:

```yaml
ITSYNCS_PUBLIC_URL: "https://my-server.my-net.ts.net"
```

Save the file. In `nano`: press Ctrl+O, Enter, then Ctrl+X.

### 4. Start the server

```sh
docker compose up -d
docker compose logs
```

The first start downloads the server, about 80 MB. Then the log ends like this:

```text
ItSyncs runs. Finish the setup now:

  1. Open https://my-server.my-net.ts.net in a browser.
  2. Type this setup code:  ABCD-EFGH-JKLM-NPQR
  3. Choose a password. Whoever has it can read every note on this server.

The code works for 30 minutes. For a new one, run:  docker compose restart
```

If you do not see these lines, wait a few seconds and run `docker compose logs` again.

- The log says that the server does not know its address yet: do step 3, and run `docker compose up -d` again.
- `docker compose up -d` answers `port is already allocated` or `address already in use`: another program uses port 8080 on this computer. Choose [another port](#another-port).
- Anything else: [Troubleshooting](TROUBLESHOOTING.md).

### 5. Finish the setup in a browser

Open your address in a browser, on any device that has Tailscale. The page leads you through the setup. It counts eight steps, and you see seven of them:

1. **Setup code.** Type the code from the log. To see the code again, run `docker exec itsyncs setup-code`.
2. **Secure address.** Your address is filled in. Press **Test the connection**. The page says **Reached**. Press **Continue**.
3. **Password.** Choose a password with 12 characters or more, and type it twice. Whoever has it can read every note on this server.
4. **Recovery codes.** The page shows 10 codes. They are your way back in if you forget the password, and they are shown only now. Copy, download or print them, and keep them in a password manager or on paper. Then type one of them back and press **I have saved them**.
5. **Authenticator app.** This step is optional. Press **Skip for now**, or press **Set it up**. [Sign in to the admin page](SIGN-IN.md#authenticator-app) says what it does.
6. **Passkey.** This step is optional too. Press **Add a passkey**, or press **Skip for now**. [Sign in to the admin page](SIGN-IN.md#passkeys) says what it does.
7. **First vault** does not show. This version has one vault, and its name is `notes`.
8. **First device.** Press **Later**. The next step of this guide connects your devices.

You now see the **Overview** page. The server is ready. Until this setup is done, no device can connect.

From now on the server asks GitHub once a day whether a newer version of ItSyncs exists, and the page tells you when there is one. It sends nothing about you, your devices or your notes, and it never updates itself. You can turn the check off under **Settings**, **New versions**. [New versions](BACKUP-AND-UPDATES.md#new-versions) says exactly what is asked.

### 6. Connect your devices

Each device needs the ItSyncs plugin in Obsidian, and a code from the admin page:

1. [Install the plugin](INSTALL-PLUGIN.md).
2. [Connect a device](CONNECT-A-DEVICE.md).

### 7. Set up the backup

Do it today. It is two commands, and one line for the scheduler: [Back up](BACKUP-AND-UPDATES.md#1-back-up).

---

## Choices before the first start

You need none of these. Each is a change to `compose.yaml`, best made before step 4. After a change, run `docker compose up -d`.

### Another port

If another program uses port 8080 on this computer, change the first `8080` in the line `127.0.0.1:8080:8080`, for example to `127.0.0.1:8090:8080`. Use the new number in step 2 too: `tailscale serve --bg 8090`.

### The data in a folder of your choice

The server does not run as `root`. It runs as a user of its own, with the number 10001, who has no rights on your computer. A folder for the data must belong to that user. If it does not, the server cannot write to it and does not start.

1. Make the folder first, then give it to that user:

   ```sh
   sudo mkdir -p /your/folder
   sudo chown 10001:10001 /your/folder
   ```

2. In `compose.yaml`, write `/your/folder:/data` in place of `itsyncs-data:/data`.

The folder must be on a disk inside this computer.

### One version, until you choose another

`compose.yaml` names the image `ghcr.io/raiz-toff/itsyncs:latest`. `latest` is the newest version at the moment Docker downloads it. If you want to be sure that nothing changes until you decide, write the number of the version in place of `latest`:

```yaml
image: ghcr.io/raiz-toff/itsyncs:0.1.0
```

[The changelog](../CHANGELOG.md) lists the versions. A careful setup uses a number.

### Build the server from the source

You need this only if you want to change the server, or do not want to use the published image. Get the source, write your address into `compose.yaml` as in step 3, and use two files together:

```sh
git clone https://github.com/raiz-toff/ItSyncs.git itsyncs
cd itsyncs
docker compose -f compose.yaml -f compose.build.yaml up -d
```

The build takes a few minutes, longer on a Raspberry Pi. Use the same two `-f` options with every `docker compose` command of the guides. The commands that start with `docker exec` stay as they are.

## Update to a new version

The admin page tells you when there is a newer version, under **Overview** and **Settings**. The server never updates itself.

The steps are in one place: [Updating the server](BACKUP-AND-UPDATES.md#5-updating-the-server). In short, for a server installed as this guide says: make a backup, then run `docker compose pull` and `docker compose up -d`. That page also has the steps for a server built from the source, what the server does to your data in an update, and how to go back to the older version.

## Stop, and remove

```sh
docker compose stop      # stop. The server finishes what it is writing first
docker compose start     # start again
docker compose down      # remove the container. The data stays
```

To delete the data too, with every note and all history on the server: `docker compose down --volumes`. The notes on your devices stay.

## More

- Is the server running well, and what do its messages mean: [Health and logs](SERVER-HEALTH.md).
- Every setting of `compose.yaml`: [Settings](SETTINGS.md).
- All guides: [the list](README.md).
