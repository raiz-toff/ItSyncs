# Install the plugin and connect a device

Do this on each device that has notes: a computer, a phone, a tablet. You need a running server first: [Install ItSyncs with Docker](INSTALL-DOCKER.md).

In Obsidian the plugin is called **ItSyncs**. It needs Obsidian 1.8.7 or newer.

## Before you start

- **This is an early version. Make a backup of the vault first**, and keep making backups. Sync is not a backup: a mistake made on one device is copied to the others. [Obsidian's page on backups](https://help.obsidian.md/backup) says how.
- There is no end-to-end encryption. Whoever runs the server can read the notes on it. Connect only to a server that you run yourself or trust, at an address that starts with `https`.
- Do not use another sync tool, such as iCloud, Syncthing or Obsidian Sync, on the same vault.

## 1. Get the plugin

The plugin is not in Obsidian's list of community plugins yet. There are two ways to get it. The first one is easier, and it is the best way on a phone.

### With BRAT

[BRAT](https://github.com/TfTHacker/obsidian42-brat) is a community plugin that installs other plugins from GitHub. It works on computers and phones.

1. In Obsidian, go to Settings, **Community plugins**. If Obsidian asks, choose **Turn on community plugins**.
2. Choose **Browse**, search for **BRAT**, install it and turn it on.
3. Open the command palette (Ctrl+P, or Cmd+P on a Mac; on a phone, pull down from the top of a note). Run **BRAT: Add a beta plugin for testing**.
4. Paste `raiz-toff/ItSyncs` and choose **Add Plugin**. Wait until BRAT says that it is installed.
5. Go to Settings, **Community plugins**. Refresh the list, and turn on **ItSyncs**.

BRAT takes three files from the newest release on GitHub: `main.js`, `manifest.json` and `styles.css`. [BRAT's guide for developers](https://github.com/TfTHacker/obsidian42-brat/blob/main/BRAT-DEVELOPER-GUIDE.md) says how it chooses them. Later, the command **BRAT: Check for updates to all beta plugins and UPDATE** gets a newer version.

### By hand

You need the three files `main.js`, `manifest.json` and `styles.css`.

**Download** them from the newest release: <https://github.com/raiz-toff/ItSyncs/releases/latest>. They are listed under **Assets**.

Or build them from the source, with [Node.js](https://nodejs.org) 24.19 or newer:

```sh
npm ci
npm run plugin:release
```

The files are then in the folder `dist/release/0.1.0`.

The three files go into the folder `.obsidian/plugins/itsyncs` inside your vault. The name `.obsidian` starts with a dot, so many file managers hide it.

#### On a computer

1. Close Obsidian.
2. Open the folder of your vault. Turn on "show hidden files" in your file manager, so that you see the folder `.obsidian`. (Windows: View, Show, Hidden items. Mac: Cmd+Shift+. in the Finder. Linux: Ctrl+H in most file managers.)
3. In `.obsidian`, make the folder `plugins` if it is not there, and in it the folder `itsyncs`.
4. Copy the three files into `.obsidian/plugins/itsyncs`.
5. Open Obsidian. Go to Settings, **Community plugins**. If Obsidian asks, choose **Turn on community plugins**. Then turn on **ItSyncs**.

#### On an Android phone

The vault must be stored on the device, in a place a file manager can open, such as `Documents`. When you make a vault, Obsidian shows where it will be.

1. Get the three files onto the phone: download them with the phone's browser, or copy them over a USB cable.
2. Open a file manager that can show hidden files. In **Files by Google**: the menu, Settings, **Show hidden files**. With a USB cable, you can use the file manager of your computer instead: choose "File transfer" on the phone.
3. Go to the folder of the vault, then `.obsidian`. Make the folder `plugins` if it is not there, and in it the folder `itsyncs`.
4. Copy the three files into `.obsidian/plugins/itsyncs`.
5. Close Obsidian completely and open it again. Go to Settings, **Community plugins**, and turn on **ItSyncs**.

#### On an iPhone or iPad

Use BRAT if you can. The Files app shows your vault under **On My iPhone**, **Obsidian**, and then the name of the vault. But it does not show folders whose name starts with a dot, and it has no setting for that. So you cannot open `.obsidian` on the phone itself.

By hand it works from a computer, for a **new** vault:

1. On the computer, make a folder with the name of the new vault. In it, make the folders `.obsidian/plugins/itsyncs`, and copy the three files into the last one.
2. Connect the iPhone with a cable. On a Mac, open the Finder, choose the iPhone, then **Files**. On Windows, open the **Apple Devices** app (or iTunes), choose the iPhone, then **Files** (in iTunes: **File Sharing**).
3. Drag the whole folder onto **Obsidian** in that list. The hidden folders come with it.
4. On the iPhone, open Obsidian. The new vault is in the list of vaults. Open it, go to Settings, **Community plugins**, choose **Turn on community plugins**, and turn on **ItSyncs**.

Your notes do not have to be in that folder: the first sync brings them from the server.

## 2. Turn it on, and read one screen

When you turn the plugin on in a vault for the first time, it shows one screen: **ItSyncs is an early version**. It says what you read in [Before you start](#before-you-start). Nothing in the vault is read, changed or sent before you answer.

1. Make a backup of the vault, if you have none.
2. Tick **I have a backup of this vault**, and press **Continue**.

On a computer, you see "Not connected" at the bottom right. A phone has no status bar: there, the plugin's icon in Obsidian's menu opens its panel, and the panel shows the status.

If you choose **Not now**, the plugin does nothing, and asks again the next time.

### A phone and a server at home

A phone needs an address of the server that starts with `https`, and it must reach that address. With [Tailscale](https://tailscale.com), as [the Docker guide sets it up](INSTALL-DOCKER.md#2-get-an-https-address):

1. Install the Tailscale app on the phone, and sign in to the same account as on the server.
2. Leave Tailscale turned on while you sync. Without it the phone does not reach the server, and the plugin says "Offline" or "No server answers". Nothing is lost: it syncs when the server is reached again.
3. The address of the server is the one you wrote into `compose.yaml`, such as `https://my-server.my-net.ts.net`. Open it in the phone's browser first. If you see the sign-in page, the phone reaches the server.

## 3. Connect the device

Each device needs a code of its own. A code works once, and for 10 minutes.

1. On the server's page, open **Devices**, choose **Add a device**, then **Show code**. You see a QR code and a short code.
2. In Obsidian on the device, go to Settings, **ItSyncs**, **Connect**.
3. Type the address of the server and the short code. Press **Continue**.
   On a phone it is easier to scan the QR code with the camera and to open the link in Obsidian: the address and the code are then filled in.
4. Check the address, and press **Connect this device**.
5. The plugin compares the vault with the server, and shows what the first sync will do: how many files are only on this device, only on the server, different, or the same. Read the numbers. Then press **Start first sync**.

You see "Synced" when it is done. The first sync deletes nothing, on the device and on the server. Where the device and the server have a different version of the same note, the two are joined if that is safe. If not, you get both.

**Start with one device.** Connect the device that has your notes, and wait for "Synced". Then connect the next one. A first sync of many files takes time: about 16 files a second were measured on one laptop. You can go on working, and you can choose **Continue in the background**.

**On the next devices, start with an empty vault if you can.** The first sync then brings every note from the server. If the vault on the second device already holds the same notes, that works too: the same files are found as the same, and nothing is copied twice.

If the plugin says "Set up the server first", finish [step 5 of the install guide](INSTALL-DOCKER.md#5-finish-the-setup-in-a-browser).

Without the page, the server's computer makes a code too:

```sh
docker exec itsyncs itsyncs pair --vault notes --device "my phone"
```

## What is synced, and what is not

Synced: your notes, and every other file in the vault, such as pictures and PDFs.

Not synced:

- The folder `.obsidian`: themes, plugins, hotkeys and settings. Each device keeps its own. Set them up on each device.
- Every file and folder whose name starts with a dot, and Obsidian's bin (`.trash`).
- On a phone: a file larger than 50 MB. The plugin says so.

On each device you can also choose folders that are not synced there, and a size above which files are not downloaded there: Settings, **ItSyncs**.

Do not use another sync tool, such as iCloud, Syncthing or Obsidian Sync, on the same vault. The plugin looks for signs of one, and asks you before it syncs beside it.

## On a phone: only while Obsidian is open

A phone syncs only while Obsidian is open on its screen. There is no sync in the background. Phones do not allow it to a plugin.

So open Obsidian and wait for "Synced" before you go offline, and after you wrote on another device. What you write while the phone is offline is kept, and it is sent the next time Obsidian is open with a connection.

## Connect again after the address changed

A device remembers the address it was connected with. If the server gets a new address, the device can no longer reach the server, and it cannot find the new address by itself. On each device:

1. Go to Settings, **ItSyncs**, **Advanced**, and choose **Disconnect**. Your files stay on the device.
2. Connect it as in [3. Connect the device](#3-connect-the-device), with the new address and a new code.

Nothing is deleted. The device compares every file with the server. Where both have a different version of a note, you get both.

The device is now in the server's list twice: once from before, once new. On the server's page, open **Devices** and remove the old entry.

## Remove the plugin from a device

1. Settings, **ItSyncs**, **Advanced**, **Disconnect**. Your files stay.
2. Turn the plugin off in Settings, **Community plugins**, and delete the folder `.obsidian/plugins/itsyncs`.
3. On the server's page, open **Devices** and remove the device.

## When something looks wrong

Nothing here deletes your files. Waiting is always safe. [The plugin's own page](../packages/plugin/README.md#when-something-looks-wrong) has a table of the messages the plugin shows and what to do for each.

To report a problem, open an issue: <https://github.com/raiz-toff/ItSyncs/issues>. In Obsidian, run the command **ItSyncs: Copy details for support**, and paste the result into the issue. It holds no names of files, no text of notes, no address and no token.
