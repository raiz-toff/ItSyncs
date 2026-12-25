<p align="center">
  <img src="packages/admin-web/assets/app-icon-192.png" width="96" height="96" alt="ItSyncs logo">
</p>

# ItSyncs

ItSyncs keeps your [Obsidian](https://obsidian.md) notes the same on all your devices, through a server that you run yourself.
It has two parts: a server in Docker with an admin page, and a plugin for Obsidian on computers and phones.
It is not made by Obsidian and not affiliated with Obsidian.

**This is an early version. Keep a backup of your notes.**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/overview-light.png">
    <img src="docs/images/overview-dark.png" alt="ItSyncs Server Overview showing sync status, convergence timeline, and live activity">
  </picture>
</p>

## Screens

| Devices & instant QR pairing | Conflict diff & safe resolution |
| --- | --- |
| ![Devices inventory and QR pairing sheet](docs/images/devices-pairing-dark.png) | ![Unified text diff for conflict copies](docs/images/conflict-diff-dark.png) |
| **Point-in-time file history** | **Themes & appearance settings** |
| ![Split-pane file history and version timeline](docs/images/history-versions-light.png) | ![Six colour themes with live workspace previews](docs/images/themes-settings-dark.png) |

## Start here

You need a computer that is always on, with Linux and Docker.

1. **[Install the server](docs/INSTALL-DOCKER.md)**: download one file, fill in one line, run `docker compose up -d`. About 5 minutes.
2. **[Install the plugin](docs/INSTALL-PLUGIN.md)** in Obsidian, on each device.
3. **[Connect a device](docs/CONNECT-A-DEVICE.md)** with a code from the server.

**[All guides](docs/README.md)** · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Questions and answers](docs/FAQ.md)

## What it does today

- **Sync through your own server.** Notes, pictures, PDFs and every other file of a vault go from each device to your server, and from there to your other devices. Nothing is sent to anyone else.
- **History.** The server keeps every version of every file. You can look at old versions on the admin page and put one back.
- **Deleted files.** A file you delete is kept on the server, and you can bring it back. When devices delete more than 20 files in one day, the server waits for you to confirm.
- **Conflicts kept as copies.** When two devices changed the same note, the changes are combined if that is safe. If not, both versions are kept, one of them as a conflict copy. Nothing is thrown away.
- **Skipped folders, and a size limit.** On each device you can name folders that are not synced there, and a size above which files are not downloaded there.
- **Pause.** One switch stops sync on a device. Nothing is lost while it is paused.
- **A check before the first sync.** The plugin shows what the first sync will do, and waits for you. The first sync deletes nothing. The plugin also looks for other sync tools on the vault, and asks before it starts beside one.
- **Admin page with sign-in.** A password, ten recovery codes and, if you want, an authenticator app and passkeys. You add and remove devices there.
- **Backup, restore and export.** One command makes a backup of everything while the server runs. Another brings a backup back, and another writes your notes out as ordinary files.
- **Docker install without a build.** One `compose.yaml` with one line to fill in. Docker downloads the server, for Intel and AMD computers and for 64-bit ARM ones, such as a Raspberry Pi.

## What it does not do

- **No end-to-end encryption.** Whoever runs the server, or has a backup file, can read every note. Use HTTPS. [The security model](docs/SECURITY-MODEL.md) says what is protected and what is not.
- **No sync in the background on phones.** A phone syncs only while Obsidian is open on its screen.
- **Settings, themes and plugins are not synced.** Each device keeps its own `.obsidian` folder.
- **One vault for each server.** Its name is `notes`.
- **Old history is never removed.** The server's data only grows.
- **It is an early version.** It was tested with care, but not by many people. Keep a backup of your notes that does not depend on ItSyncs.
- **It is not in Obsidian's list of community plugins.** You install the plugin with BRAT or by hand.

## Report a problem

Open an issue: <https://github.com/raiz-toff/ItSyncs/issues>. [Get help, and report a problem](docs/GET-HELP.md) says what to write and what to copy.

For a security problem, do not open an issue. Read [SECURITY.md](SECURITY.md).

## Licence

- The server, the admin page and everything else in this repository: GNU Affero General Public License, version 3 only (AGPL-3.0-only). The text is in [`LICENSE`](LICENSE).
- The plugin, and the packages it is built from: MIT. The text is in [`packages/plugin/LICENSE`](packages/plugin/LICENSE).

Each folder in `packages/` has the `LICENSE` file that applies to it.

Developers: [`TRY-IT.md`](TRY-IT.md) runs everything on one computer from the source.
