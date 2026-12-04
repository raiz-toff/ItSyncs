# Install ItSyncs with Docker

This guide puts the ItSyncs server on a computer of yours that is always on: a small PC, a Raspberry Pi, a NAS. Your devices then sync their Obsidian notes through it.

It takes about 20 minutes. Do the steps in order.

> **This is an early version. Keep a backup of your notes.**
> There is no end-to-end encryption: whoever runs the server, or has a backup of it, can read every note. [The security model](SECURITY-MODEL.md) says what is protected and what is not.

## What you need

- A computer that is always on, with Linux, [Docker](https://docs.docker.com/engine/install/) and Git. It may have an Intel or AMD processor, or a 64-bit ARM one (Raspberry Pi 3, 4 or 5 with a 64-bit system). A 32-bit system does not work.
- Free space on a disk inside that computer: about 2 GB for the server itself, and at least three times the size of your notes. [Disk space](#disk-space) says why. A network share does not work for the data.
- An HTTPS address for the server. Obsidian on a phone talks to nothing else. Step 2 gets you one in two minutes.

**If a command answers `permission denied`,** put `sudo` in front of it and run it again, for example `sudo docker compose up -d`. On many systems `docker` and `tailscale` need that.

## Install

### 1. Get the source

```sh
git clone https://github.com/raiz-toff/ItSyncs.git itsyncs
cd itsyncs
```

Run every command of this guide in this folder.

### 2. Get an HTTPS address

The easiest way is [Tailscale](https://tailscale.com). It is free for personal use, and it opens no port to the internet: only your own devices reach the server.

1. Install Tailscale on this computer and on every device with notes. Sign in to the same account on all of them.
2. On this computer, run:

   ```sh
   tailscale serve --bg 8080
   ```

   It shows your address, such as `https://my-server.my-net.ts.net`. Write it down. Tailscale may ask you once to turn on HTTPS.

Nothing listens on port 8080 yet, and that is fine: step 4 starts the server. If Tailscale warns about it, or the address shows an error page for now, go on.

Do you have a domain and a reverse proxy already? See [Other ways to HTTPS](#other-ways-to-https).

### 3. Write the address into `compose.yaml`

Open the file in an editor, for example with `nano compose.yaml`. Find this line:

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

The first start builds the server. It downloads a few hundred MB and takes a few minutes, longer on a Raspberry Pi. Then the log ends like this:

```text
ItSyncs runs. Finish the setup now:

  1. Open https://my-server.my-net.ts.net in a browser.
  2. Type this setup code:  ABCD-EFGH-JKLM-NPQR
  3. Choose a password. Whoever has it can read every note on this server.

The code works for 30 minutes. For a new one, run:  docker compose restart
```

If you do not see these lines, wait a few seconds and run `docker compose logs` again.

### 5. Finish the setup in a browser

Open your address in a browser, on any device that has Tailscale. The page leads you through the setup. It counts eight steps, and you see seven of them:

1. **Setup code.** Type the code from the log. To see the code again, run `docker exec itsyncs setup-code`.
2. **Secure address.** Your address is filled in. Press **Test the connection**. The page says **Reached**. Press **Continue**.
3. **Password.** Choose a password with 12 characters or more, and type it twice. Whoever has it can read every note on this server.
4. **Recovery codes.** The page shows 10 codes. They are your way back in if you forget the password, and they are shown only now. Copy, download or print them, and keep them in a password manager or on paper. Then type one of them back and press **I have saved them**.
5. **Authenticator app.** This step is optional. Press **Skip for now**, or press **Set it up** to ask for a code from an app such as Aegis or Google Authenticator at each sign-in. You can turn it on later under **Settings**.
6. **Passkey.** This step is optional too. Press **Add a passkey** to sign in later with your fingerprint, face or screen lock, or press **Skip for now**. A passkey belongs to the address in `ITSYNCS_PUBLIC_URL`. You can add one later under **Settings**.
7. **First vault** does not show. This version has one vault, and its name is `notes`.
8. **First device.** Press **Later**. The next step of this guide connects your devices.

You now see the **Overview** page. The server is ready. Until this setup is done, no device can connect.

### 6. Connect your devices

Each device needs the ItSyncs plugin in Obsidian, and a code from the server. [Install the plugin and connect a device](INSTALL-PLUGIN.md) says how, step by step.

### 7. Set up the backup

Do it today. It is one command, and one line for the scheduler: [Back up](BACKUP-AND-UPDATES.md#1-back-up).

---

## Is it running well?

```sh
docker compose ps
```

`(healthy)` means that the server answers. For more:

```sh
docker exec itsyncs itsyncs status      # "phase": "serving" is good
docker exec itsyncs itsyncs attention   # what waits for you
docker compose logs --tail 50               # if it did not start, the last lines say why
```

## You forgot the password

On the sign-in page, choose **Forgot password?**. Type one of your recovery codes and a new password. Each code works once.

If the recovery codes are gone too, run this on the server's computer:

```sh
docker exec itsyncs reset-code
```

It prints a code that works once, for 15 minutes. On the sign-in page, choose **Forgot password?**, then **I have a code from the server**. Type the code and a new password. The page then shows 10 new recovery codes. Save them as before.

In both cases your devices sync the whole time, no note is touched, and every browser is signed out.

## You lost a phone or a laptop

On the server's page, open **Devices**, find the device, and choose **Remove device**. From that moment it can no longer sync: it gets nothing new and can send nothing.

- The notes that are already on the lost device stay on it. The server cannot delete them there. Protect your devices with a screen lock and an encrypted disk.
- The notes on the server and on your other devices are not touched.
- If you find the device again, connect it again with a new code. Nothing is deleted. Every file is compared with the server.

The same from the command line:

```sh
docker exec itsyncs itsyncs devices                          # the list, with the id of each device
docker exec itsyncs itsyncs remove-device --device <id>
```

## Disk space

**Today the server keeps every version of every note for ever**, and deleted notes too. So the space it uses only grows. A way to remove old history comes in a later version.

What the server keeps for each file: the file itself, one more copy as its newest version, and one copy of every older version. So it needs twice the size of your notes on the first day, and more over time. A backup needs its own size once more while it is made. Notes are small, so all this grows slowly. Pictures, PDFs and other large files that change often make it grow fast.

To see how much is used:

```sh
docker exec itsyncs itsyncs status      # "contentBytes": what your notes and their history take
docker system df -v                         # the line of the volume itsyncs_itsyncs-data
df -h                                       # how full the disk is
```

### When the disk is nearly full

The server protects what it already has. When less than 5 % of the disk is free, or less than 1 GB, it takes no new content. Nothing is lost: each device keeps its changes and sends them when there is room again.

You see it with `docker exec itsyncs itsyncs attention`: it shows `quota`. What to do:

1. Make room **outside** the server's data: delete other files, old backups that you have copies of, or unused Docker images (`docker image prune`).
2. Or move the server to a bigger disk: [Move to a new computer](BACKUP-AND-UPDATES.md#6-move-to-a-new-computer).

Never delete files inside the server's volume by hand. The notes and their history belong together.

Devices go on by themselves when there is room. You do not need to restart anything.

## Update to a new version

1. Make a backup first: [Back up](BACKUP-AND-UPDATES.md#1-back-up).
2. Then:

   ```sh
   git pull
   docker compose up -d --build
   ```

Your notes, their history and your devices stay: they are in the volume, not in the container. Devices notice a short pause.

If the new version does not start, the log says why. What the server does to your data in an update, and how to go back to the older version, is in [Updating the server](BACKUP-AND-UPDATES.md#5-updating-the-server).

## Back up, restore, move

There is one way to do each of these, and it has its own guide: [Backup, restore, export and updates](BACKUP-AND-UPDATES.md).
Do not copy the Docker volume by hand: a copy made while the server runs can be broken.

## Other ways to HTTPS

The server takes requests only from an HTTPS front on the same computer. That is why `compose.yaml` offers port 8080 to this computer alone (`127.0.0.1`). Any front works if it does three things: it sends the requests to `http://127.0.0.1:8080`, it passes WebSocket connections on, and it sets the header `X-Forwarded-Proto: https`.

**Caddy** does all three by itself and gets the certificate too. Its whole `Caddyfile`:

```text
notes.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

**nginx**, inside your `server` block for HTTPS:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    client_max_body_size 0;
    proxy_read_timeout 300s;
}
```

**The reverse proxy of a NAS** (Synology, QNAP and others): make a rule from your HTTPS name to `http://localhost:8080`, and turn on WebSocket in the rule.

In every case, write the HTTPS address into `ITSYNCS_PUBLIC_URL` and run `docker compose up -d`.

If the browser says that there are too many redirects, or the page says that it was opened without a secure connection: the request did not come through your front, or the front does not set `X-Forwarded-Proto: https`.

## Change the address later

1. Write the new address into `ITSYNCS_PUBLIC_URL` and run `docker compose up -d`.
2. Each device remembers the address it was connected with. So connect each device again, at the new address: [Connect again after the address changed](INSTALL-PLUGIN.md#connect-again-after-the-address-changed). Nothing is deleted.
3. Passkeys belong to the address in `ITSYNCS_PUBLIC_URL`, which must be `https://` and a name (not an IP address). Changing that address ends every passkey: sign in with your password and add them again.

## Settings in `compose.yaml`

After a change, run `docker compose up -d`.

| Line | What it is for |
| --- | --- |
| `ITSYNCS_PUBLIC_URL` | The HTTPS address of the server. The one line you must fill in |
| `ITSYNCS_TRUSTED_PROXIES` | From where the server believes that a request came over HTTPS. Leave it |
| `127.0.0.1:8080:8080` | Change the first `8080` if another program uses that port. Then use the new number in step 2 too |
| `itsyncs-data:/data` | Where the data is kept: a Docker volume. Leave it, unless you want the data in a folder of your choice (below) |

A setting the server does not know stops it at the start, and the log names it. More settings are listed in `packages/server-app/README.md`.

### The data in a folder of your choice

Do this before the first start.

The server does not run as `root`. It runs as a user of its own, with the number 10001, who has no rights on your computer. A folder for the data must belong to that user. If it does not, the server cannot write to it and does not start.

1. Make the folder first, then give it to that user:

   ```sh
   sudo mkdir -p /your/folder
   sudo chown 10001:10001 /your/folder
   ```

2. In `compose.yaml`, write `/your/folder:/data` in place of `itsyncs-data:/data`.

The folder must be on a disk inside this computer.

## Stop, and remove

```sh
docker compose stop      # stop. The server finishes what it is writing first
docker compose start     # start again
docker compose down      # remove the container. The data stays
```

To delete the data too, with every note and all history on the server: `docker compose down --volumes`. The notes on your devices stay.

## Build the image without starting it

```sh
sh tools/docker/build.sh
```

It makes the image `itsyncs:local` on this computer. Nothing is sent anywhere. `docker compose build` does the same.
