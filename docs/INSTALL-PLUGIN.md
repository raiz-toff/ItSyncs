# Install the plugin

Do this on each device that has notes: a computer, a phone, a tablet. You need a running server first: [Install ItSyncs with Docker](INSTALL-DOCKER.md).

In Obsidian the plugin is called **ItSyncs**. It needs Obsidian 1.8.7 or newer.

On this page:

- [Before you start](#before-you-start)
- [With BRAT](#with-brat): the easy way, and the best way on a phone
- [By hand](#by-hand): [computer](#on-a-computer), [Android](#on-an-android-phone), [iPhone or iPad](#on-an-iphone-or-ipad)
- [Turn it on, and read one screen](#turn-it-on-and-read-one-screen)
- [Update the plugin](#update-the-plugin)
- [Remove the plugin from a device](#remove-the-plugin-from-a-device)

## Before you start

- **This is an early version. Make a backup of the vault first**, and keep making backups. Sync is not a backup: a mistake made on one device is copied to the others. [Obsidian's page on backups](https://help.obsidian.md/backup) says how.
- There is no end-to-end encryption. Whoever runs the server can read the notes on it. Connect only to a server that you run yourself or trust, at an address that starts with `https`.
- Do not use another sync tool, such as iCloud, Syncthing or Obsidian Sync, on the same vault.

The plugin is not in Obsidian's list of community plugins. There are two ways to get it.

## With BRAT

[BRAT](https://github.com/TfTHacker/obsidian42-brat) is a community plugin that installs other plugins from GitHub. It works on computers and phones.

1. In Obsidian, go to Settings, **Community plugins**. If Obsidian asks, choose **Turn on community plugins**.
2. Choose **Browse**, search for **BRAT**, install it and turn it on.
3. Open the command palette (Ctrl+P, or Cmd+P on a Mac; on a phone, pull down from the top of a note). Run **BRAT: Add a beta plugin for testing**.
4. Paste `raiz-toff/ItSyncs` and choose **Add Plugin**. Wait until BRAT says that it is installed.
5. Go to Settings, **Community plugins**. Refresh the list, and turn on **ItSyncs**.

BRAT takes three files from the newest release on GitHub: `main.js`, `manifest.json` and `styles.css`. [BRAT's guide for developers](https://github.com/TfTHacker/obsidian42-brat/blob/main/BRAT-DEVELOPER-GUIDE.md) says how it chooses them.

## By hand

You need the three files `main.js`, `manifest.json` and `styles.css`.

**Download** them from the newest release: <https://github.com/raiz-toff/ItSyncs/releases/latest>. They are listed under **Assets**.

Or build them from the source, with [Node.js](https://nodejs.org) 24.19 or newer:

```sh
npm ci
npm run plugin:release
```

The files are then in the folder `dist/release/0.1.0`.

The three files go into the folder `.obsidian/plugins/itsyncs` inside your vault. The name `.obsidian` starts with a dot, so many file managers hide it.

### On a computer

1. Close Obsidian.
2. Open the folder of your vault. Turn on "show hidden files" in your file manager, so that you see the folder `.obsidian`. (Windows: View, Show, Hidden items. Mac: Cmd+Shift+. in the Finder. Linux: Ctrl+H in most file managers.)
3. In `.obsidian`, make the folder `plugins` if it is not there, and in it the folder `itsyncs`.
4. Copy the three files into `.obsidian/plugins/itsyncs`.
5. Open Obsidian. Go to Settings, **Community plugins**. If Obsidian asks, choose **Turn on community plugins**. Then turn on **ItSyncs**.

### On an Android phone

The vault must be stored on the device, in a place a file manager can open, such as `Documents`. When you make a vault, Obsidian shows where it will be.

1. Get the three files onto the phone: download them with the phone's browser, or copy them over a USB cable.
2. Open a file manager that can show hidden files. In **Files by Google**: the menu, Settings, **Show hidden files**. With a USB cable, you can use the file manager of your computer instead: choose "File transfer" on the phone.
3. Go to the folder of the vault, then `.obsidian`. Make the folder `plugins` if it is not there, and in it the folder `itsyncs`.
4. Copy the three files into `.obsidian/plugins/itsyncs`.
5. Close Obsidian completely and open it again. Go to Settings, **Community plugins**, and turn on **ItSyncs**.

### On an iPhone or iPad

Use BRAT if you can. The Files app shows your vault under **On My iPhone**, **Obsidian**, and then the name of the vault. But it does not show folders whose name starts with a dot, and it has no setting for that. So you cannot open `.obsidian` on the phone itself.

By hand it works from a computer, for a **new** vault:

1. On the computer, make a folder with the name of the new vault. In it, make the folders `.obsidian/plugins/itsyncs`, and copy the three files into the last one.
2. Connect the iPhone with a cable. On a Mac, open the Finder, choose the iPhone, then **Files**. On Windows, open the **Apple Devices** app (or iTunes), choose the iPhone, then **Files** (in iTunes: **File Sharing**).
3. Drag the whole folder onto **Obsidian** in that list. The hidden folders come with it.
4. On the iPhone, open Obsidian. The new vault is in the list of vaults. Open it, go to Settings, **Community plugins**, choose **Turn on community plugins**, and turn on **ItSyncs**.

Your notes do not have to be in that folder: the first sync brings them from the server.

## Turn it on, and read one screen

When you turn the plugin on in a vault for the first time, it shows one screen: **ItSyncs is an early version**. It says what you read in [Before you start](#before-you-start). Nothing in the vault is read, changed or sent before you answer.

1. Make a backup of the vault, if you have none.
2. Tick **I have a backup of this vault**, and press **Continue**.

On a computer, you see "Not connected" at the bottom right. A phone has no status bar: there, the plugin's icon in Obsidian's menu opens its panel, and the panel shows the status.

If you choose **Not now**, the plugin does nothing, and asks again the next time.

**Next:** [Connect a device](CONNECT-A-DEVICE.md).

## Update the plugin

The plugin does not update itself.

- With BRAT: run the command **BRAT: Check for updates to all beta plugins and UPDATE**.
- By hand: download the three files of the newer release, and put them in place of the old ones. Then turn the plugin off and on again, or restart Obsidian.

[The changelog](../CHANGELOG.md) says what changed.

## Remove the plugin from a device

1. Settings, **ItSyncs**, **Advanced**, **Disconnect**. Your files stay.
2. Turn the plugin off in Settings, **Community plugins**, and delete the folder `.obsidian/plugins/itsyncs`.
3. On the admin page, open **Devices** and remove the device.

The plugin's own data stays in Obsidian's storage on that device. It holds parts of your notes, and it goes when you clear Obsidian's data.
