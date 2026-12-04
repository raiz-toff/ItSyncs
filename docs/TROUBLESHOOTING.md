# Troubleshooting

Each entry says what you see, why, and what to do. **Nothing here deletes your files. Waiting is always safe.** If in doubt, pause sync on the device, and make a copy of the vault's folder.

The plugin shows a sentence for every problem, never a bare code. If you look for one message of the plugin, the full list is here: [Every message of the plugin](PROBLEM-CODES.md).

**The server and its address**

- [You cannot reach the server](#you-cannot-reach-the-server)
- [The browser says "too many redirects"](#the-browser-says-too-many-redirects)
- [The admin page says it was opened without a secure connection](#the-admin-page-says-it-was-opened-without-a-secure-connection)
- [The server does not start](#the-server-does-not-start)
- [Docker cannot download the server](#docker-cannot-download-the-server)
- [Settings says "Could not reach GitHub"](#settings-says-could-not-reach-github)

**Signing in**

- [You forgot the password](#you-forgot-the-password)
- [You were signed out](#you-were-signed-out)
- [The page says "There were too many tries"](#the-page-says-there-were-too-many-tries)
- [The authenticator code is refused](#the-authenticator-code-is-refused)
- [The passkey does not work at this address](#the-passkey-does-not-work-at-this-address)

**Connecting a device**

- [The code does not work](#the-code-does-not-work)
- [The plugin says "Set up the server first"](#the-plugin-says-set-up-the-server-first)
- [The plugin found another sync tool](#the-plugin-found-another-sync-tool)
- [The old plugin and the new one are both turned on](#the-old-plugin-and-the-new-one-are-both-turned-on)
- [The plugin says "Another window syncs this vault"](#the-plugin-says-another-window-syncs-this-vault)

**Syncing**

- [Sync says "Needs attention"](#sync-says-needs-attention)
- [The plugin says a name is not accepted](#the-plugin-says-a-name-is-not-accepted)
- [A file cannot exist on this device](#a-file-cannot-exist-on-this-device)
- [A file is too large for this device](#a-file-is-too-large-for-this-device)
- [The plugin says "Connect again"](#the-plugin-says-connect-again)
- [The plugin says "Update needed"](#the-plugin-says-update-needed)
- [The plugin says "Server paused sync" or "Waiting for the owner"](#the-plugin-says-server-paused-sync-or-waiting-for-the-owner)
- [The phone did not sync](#the-phone-did-not-sync)
- [Themes and settings are not on the other device](#themes-and-settings-are-not-on-the-other-device)
- [A file with "(conflict from ...)" in its name appeared](#a-file-with-conflict-from--in-its-name-appeared)
- [A delete did not happen on the other devices](#a-delete-did-not-happen-on-the-other-devices)

**Space**

- [The server's disk is full](#the-servers-disk-is-full)
- [The device is full](#the-device-is-full)

**Still stuck?** [Report a problem](GET-HELP.md).

---

## The server and its address

### You cannot reach the server

**You see:** The browser does not open the server's address. Or the plugin says "Offline", or "No server answers at ...".

**Why:** The server does not run, the HTTPS front does not run, or the device is not in the network that reaches it.

**Do this:**

1. On the server's computer, run `docker compose ps`. It should say `(healthy)`. If it does not: [The server does not start](#the-server-does-not-start).
2. On the server's computer, run `curl -i http://127.0.0.1:8080/healthz`. `200 OK` means that the server itself answers. Then the problem is in front of it.
3. With Tailscale: is Tailscale on, on the server and on the device, in the same account? Run `tailscale serve status` on the server: it should show your address and port 8080.
4. Is the address in the plugin the same as `ITSYNCS_PUBLIC_URL` in `compose.yaml`? In Obsidian, run **ItSyncs: Test the connection**. It says which of four steps does not work.

Nothing is lost while the server cannot be reached. Each device keeps its changes and sends them later.

### The browser says "too many redirects"

**You see:** The browser shows an error such as "too many redirects" or "redirected you too many times" at the server's address.

**Why:** The server got your request without the sign that it came over HTTPS, so it sent the browser to the HTTPS address, again and again. Either the request did not come through your HTTPS front, or the front does not set the header `X-Forwarded-Proto: https`, or the front is not at the address in `ITSYNCS_TRUSTED_PROXIES`.

**Do this:**

1. Open the address that is in `ITSYNCS_PUBLIC_URL`, and no other: not `http://...`, and not the computer's number with `:8080`.
2. Check your front against [What every front must do](HTTPS.md#what-every-front-must-do). With nginx, the line `proxy_set_header X-Forwarded-Proto https;` is the one that is often missing.
3. Does the front run in a container of its own? Then the server does not believe it yet: [A front in a container of its own](HTTPS.md#a-front-in-a-container-of-its-own).

### The admin page says it was opened without a secure connection

**You see:** "This page was opened without a secure connection, so the server takes no password here."

**Why:** The same as above: the request did not arrive as HTTPS. The server takes a password only over HTTPS, or in a browser on the server's own computer.

**Do this:** Open the address that starts with `https`. If that is the address you opened, do the steps of [the entry above](#the-browser-says-too-many-redirects).

### The server does not start

**You see:** `docker compose ps` shows `Restarting`, or no `(healthy)`.

**Why:** The last lines of the log say it in one sentence.

**Do this:** Run `docker compose logs --tail 20`, and look the sentence up in [The server does not start](SERVER-HEALTH.md#the-server-does-not-start).

### Docker cannot download the server

**You see:** `docker compose up -d` ends with `no matching manifest for linux/arm/v7`, or a similar line with `manifest`.

**Why:** The server is made for 64-bit systems: Intel and AMD (`amd64`), and 64-bit ARM (`arm64`). A 32-bit system, such as an older Raspberry Pi system, has no image.

**Do this:** Use a 64-bit system. On a Raspberry Pi 4 or 5, install the 64-bit version of its system.

If the line says `denied` or `not found` instead, check the `image:` line of `compose.yaml` for a typing mistake. It is `ghcr.io/raiz-toff/itsyncs:latest`, or a version from [the changelog](../CHANGELOG.md) in place of `latest`.

### Settings says "Could not reach GitHub"

**You see:** On the admin page, under **Settings**, **New versions**: "Could not reach GitHub."

**Why:** Once a day the server asks GitHub whether a newer version of ItSyncs exists. This time it got no answer: the server has no way out to the internet, a firewall stops the request, or GitHub did not answer. This is normal for a server without internet access. Sync is not affected.

**Do this:** Nothing, if the server is meant to have no internet access. Look at [the changelog](../CHANGELOG.md) now and then to see whether there is a newer version, or turn the check off: [New versions](BACKUP-AND-UPDATES.md#new-versions). If the server should reach the internet, press **Check now** a minute later. The server tries again by itself the next day.

## Signing in

### You forgot the password

**Do this:** On the sign-in page, choose **Forgot password?**, and use a recovery code. Without a recovery code, the server's computer makes a code: `docker exec itsyncs reset-code`. Every step: [You forgot the password](SIGN-IN.md#you-forgot-the-password) and [You lost everything](SIGN-IN.md#you-lost-everything).

Your devices keep syncing the whole time.

### You were signed out

**You see:** The admin page asks for the password, though you were signed in before. It may happen after an update.

**Why:** A sign-in does not last for ever. It ends:

- after 12 hours without use, and after 7 days in any case;
- when the password was changed or reset, in every other browser;
- when you chose **Sign out everywhere**;
- when the server's data was brought back from a backup;
- once, if you used a test version from before 0.1.0: [the product got a new name](RENAME.md#the-admin-page), and so did its cookie.

**Do this:** Sign in again. Nothing else changed, and your devices were not affected: they do not use the password.

### The page says "There were too many tries"

**Why:** After several wrong passwords or codes, the server makes the address that tried wait, up to 15 minutes. This slows down somebody who guesses.

**Do this:** Wait some minutes, then try again. Devices sync the whole time.

### The authenticator code is refused

**You see:** "That code does not match", again and again. Or: "That code belongs to another time, so it was not taken. The clock of the server or of your phone may be wrong." The page then shows the server's clock and your device's clock.

**Why:** The 6-digit codes are made from the time. The clocks of the server and of the phone must be right to within half a minute. A code also works only once.

**Do this:**

1. Compare the two clocks the page shows with the real time.
2. If the phone is wrong: turn on the automatic date and time in the phone's settings.
3. If the server is wrong: on the server's computer, run `date`. Set the clock right, and turn on its time sync (on most Linux systems: `sudo timedatectl set-ntp true`).
4. Wait for the next code in the app, and type it.

If you cannot use the app at all: [You lost the phone with the authenticator app](SIGN-IN.md#you-lost-the-phone-with-the-authenticator-app).

### The passkey does not work at this address

**You see:** No button **Sign in with a passkey**, and a sentence that says why. Or the browser offers no passkey.

**Why and what to do:**

| The page says | Do this |
| --- | --- |
| Passkeys work only at an address that starts with https | Open the page at its HTTPS address |
| Passkeys work only at another address than this page was opened at | A passkey belongs to the address in `ITSYNCS_PUBLIC_URL`. Open the page at that address |
| Passkeys need the server's address | Write the address into `ITSYNCS_PUBLIC_URL` in `compose.yaml`, and run `docker compose up -d` |
| This browser can't use passkeys | Use another browser, or sign in with your password |
| That passkey does not sign in here | It was removed, or it belongs to another server. Sign in with your password |

The address must be a name, such as `my-server.my-net.ts.net`. A passkey does not work at an address made of numbers. After the address of the server changed, the old passkeys no longer work: sign in with your password, remove them under **Settings**, and add new ones.

The password always keeps working.

## Connecting a device

### The code does not work

**Do this:** Look the message up in [The code does not work](CONNECT-A-DEVICE.md#the-code-does-not-work). In most cases, make a new code on the admin page: a code works once, and for 10 minutes.

### The plugin says "Set up the server first"

**Why:** The server answers, but nobody has chosen its password yet. Until then it accepts no changes.

**Do this:** Open the server's address in a browser, and finish [step 5 of the install guide](INSTALL-DOCKER.md#5-finish-the-setup-in-a-browser). The device then goes on by itself. Its changes are kept meanwhile.

### The plugin found another sync tool

**You see:** The status "Waiting for your answer", and a screen "Another sync tool on this vault".

**Why:** The plugin found signs that iCloud Drive, OneDrive, Dropbox, Google Drive, Syncthing, Obsidian Sync or another tool also syncs this vault. Two sync tools on one vault can undo each other's work. A cloud tool that removes files from the device to save space looks to sync like you deleting them.

**Do this:** Turn the other tool off for this vault, or move the vault out of the folder it syncs. Then nothing more is asked. If you are sure that you want both, tick the box and choose **Sync anyway**. Nothing is sent or received until you choose.

### The old plugin and the new one are both turned on

**You see:** ItSyncs does not sync, and says that the old plugin is still turned on in this vault.

**Why:** Only for people who used a test version from before 0.1.0, when the plugin had another name. Obsidian sees the two as two plugins. ItSyncs took over the connection of the old one, and it does not sync beside it.

**Do this:** In Obsidian, go to Settings, **Community plugins**. Turn the old plugin off, and remove it. Leave **ItSyncs** on. [The page about the new name](RENAME.md#the-plugin) has every step.

### The plugin says "Another window syncs this vault"

**Why:** The same vault is open in two windows of Obsidian on this computer. Only one of them syncs.

**Do this:** Close one of the two windows. Your files are kept.

## Syncing

### Sync says "Needs attention"

**You see:** The status "1 item needs attention", or a larger number.

**Why:** For some files the plugin will not decide by itself, because a wrong guess could lose something. Nothing is deleted while you decide.

**Do this:** Open the panel (the command **ItSyncs: Show sync status**), and look at the list **Needs attention**. Each item says what happened, what is kept, and what you can do. The usual items:

| The item says | It means | Do this |
| --- | --- | --- |
| Can't sync yet: name already used | Two names differ only in capital letters, and some devices cannot hold both | Rename or move one of the two |
| Can't sync yet: name or folder not accepted | [See below](#the-plugin-says-a-name-is-not-accepted) | Rename the file, or move it |
| Old copy kept on this device | The server deleted or moved this file earlier, and this device still had its old copy | **Keep** it, or **Remove this copy**. If you edit it, it syncs as a new file |
| Missing on this device | The file is gone from this device, and Obsidian reported no delete. The device sent no delete | **Download again**, or **Leave it**. To delete it everywhere, download it again and then delete it in Obsidian |
| Delete waiting for approval | The server paused a delete and asks its owner | Nothing on the device. The owner decides on the admin page: [Many deletes at once](HISTORY.md#many-deletes-at-once) |
| Can't save here yet: something is in the way | Another file or folder on this device has the place of a file from the server | Rename or move what is in the way |

Every item, word for word: [Items](PROBLEM-CODES.md#items).

### The plugin says a name is not accepted

**You see:** "Can't sync yet: name or folder not accepted". The file stays on the device and is not synced.

**Why:** The file must be able to exist on every device and on the server. Some names cannot. The item says which rule the name breaks:

| The item adds | The rule |
| --- | --- |
| The name or a folder has a backslash, starts with a drive letter, or is only "." or ".." | Such a name would point outside the vault |
| The name or a folder is longer than 255 bytes | That is 255 plain Latin letters, and fewer of other letters |
| The folders and the name together are longer than 1,024 characters | |
| The name or a folder has a character that can't be seen, such as a tab | |
| The name or a folder has nothing that can be seen but dots | |
| The name or a folder has a broken character | The name was damaged somewhere, often by another tool |

**Do this:** Rename the file, or move it to another folder. It then syncs by itself.

If the item says "folder is not synced": the file is in a place that is never synced, such as the settings folder or a folder whose name starts with a dot. [What is synced](WHAT-IS-SYNCED.md#never-synced) lists these places.

### A file cannot exist on this device

**You see:** Under **Not on this device**: "Name not allowed on this device".

**Why:** The file is fine on the server and on your other devices, but this device cannot hold a file of that name. Windows, for example, takes no `:`, `?`, `*`, `"`, `<`, `>` or `|` in a name, and no names such as `CON` or `NUL`. The file was not saved here, and nothing was deleted.

**Do this:** Rename the file on another device, to a name every device can hold. It then arrives here.

### A file is too large for this device

**You see:** Under **Not on this device**: "Too large for this device".

**Do this:** If the device has space, raise the limit: [The size limit](WHAT-IS-SYNCED.md#the-size-limit). The file is downloaded the next time it changes on the server.

### The plugin says "Connect again"

**Why:** The server no longer accepts this device. It was removed on the admin page, or the server's data was brought back from a backup.

**Do this:** [Connect it again](CONNECT-A-DEVICE.md#when-the-plugin-says-connect-again) with a new code. Your files and unsent changes are kept.

### The plugin says "Update needed"

**Why:** The plugin and the server use versions that do not work together.

**Do this:** [Update the plugin](INSTALL-PLUGIN.md#update-the-plugin). If it is up to date, [update the server](BACKUP-AND-UPDATES.md#5-updating-the-server). Your files and unsent changes are kept.

### The plugin says "Server paused sync" or "Waiting for the owner"

**Why:** The server stopped syncing and waits for its owner. The usual reason: its data was brought back from a backup, and the owner must confirm that before devices send what they have.

**Do this:** On a device, nothing: it tries again by itself. As the owner, open the admin page, or run `docker exec itsyncs itsyncs status` and follow [After the restore](BACKUP-AND-UPDATES.md#after-the-restore-your-devices).

### The phone did not sync

**Why:** A phone syncs only while Obsidian is open on its screen. And it must reach the server: with Tailscale, the Tailscale app must be on.

**Do this:** Open Obsidian, and wait for "Synced". [Connect a phone with Tailscale](PHONE-WITH-TAILSCALE.md#good-to-know) says more.

### Themes and settings are not on the other device

**Why:** The settings folder `.obsidian` is never synced. Each device keeps its own themes, plugins, hotkeys and settings.

**Do this:** Set them up on each device. [What is synced](WHAT-IS-SYNCED.md#never-synced) says why.

### A file with "(conflict from ...)" in its name appeared

**Why:** The same file was changed on two devices before they could sync, and the changes could not be combined. Both versions are kept.

**Do this:** Compare the two when you have time, and keep the one you want: [Conflicts](CONFLICTS.md).

### A delete did not happen on the other devices

**Why:** One of three things:

- More than 20 files were deleted in one day, so the server paused the deletes and asks its owner: [Many deletes at once](HISTORY.md#many-deletes-at-once).
- The file was changed on another device at the same time. Then the change wins, and the file comes back. The plugin's **Activity** list says "Delete not applied" or "File brought back".
- The file was removed by another program, not in Obsidian. Then the plugin sent no delete, and lists the file as "Missing on this device".

**Do this:** Delete the file again in Obsidian, if you do not want it.

## Space

### The server's disk is full

**You see:** On a device, the **Activity** list says "The server asked to wait", and changes are not sent. On the server, `docker exec itsyncs itsyncs attention` shows `quota`.

**Why:** When less than 5 % of the server's disk is free, or less than 1 GB, the server takes no new content, to protect what it has.

**Do this:** Make room on the server's disk: [When the disk is nearly full](DISK-SPACE.md#when-the-disk-is-nearly-full). Nothing is lost. Devices send their changes by themselves when there is room.

### The device is full

**You see:** "Device full: sync paused".

**Do this:** Free some space on the device: empty the trash, or remove files or apps you do not need. Do not clear Obsidian's own data, because unsent changes are kept there. Sync goes on by itself.
