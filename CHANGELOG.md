# Changelog

## 0.2.0

What is new:

- Sync is faster when many small files change at once. Small files travel together in one request, the server saves a group of files in one step, and a device downloads many small files in one request. In our test, 5,000 new one-line notes went from one device to another in about 70 seconds, where 0.1.0 took almost 4 minutes. The very first sync of a device is not faster yet.
- A plugin of 0.1.0 works with a server of 0.2.0, and a plugin of 0.2.0 works with a server of 0.1.0. Update the server and the plugins in any order.
- The server is published as a Docker image, `ghcr.io/raiz-toff/itsyncs`, for Intel and AMD processors and for 64-bit ARM. The file `compose.yaml` downloads it: you need no source. `compose.build.yaml` builds from source for those who want that.
- The admin page tells you when a newer version of ItSyncs exists: a notice on the Overview, and "New versions" under Settings, with "What is new" and "How to update". The server only tells you. It never updates itself.
- To find out, the server asks GitHub once a day for the newest release of ItSyncs. It sends nothing about your server, your devices or your notes. Turn it off under Settings, or with `ITSYNCS_UPDATE_CHECK=no`.
- The first start, "Forgot password?", "How to update" and the backup steps of the admin page show the command that fits how the server runs: with Docker, in a try, or started directly.
- The Devices page marks a device whose plugin is older than the server.
- Behind a reverse proxy that marks a live connection with `X-Forwarded-Proto: wss`, as Traefik does, the plugin's live connection is accepted.
- "Health and backup" on the admin page names the backup command, which needs no stop of the server.
- Guides for everything, under `docs/`: start at `docs/README.md`.

What is still not in it: the list under 0.1.0 holds.

## 0.1.0

The first public version. It is an early version: keep a backup of your notes.

What is in it:

- A server that you run with Docker, and a plugin for Obsidian on computers, Android phones, iPhones and iPads.
- Notes and other files of a vault are kept the same on all connected devices.
- The server keeps every version of every file. You can look at old versions and bring one back.
- Deleted files are kept on the server and can be brought back.
- When two devices changed the same note and the changes cannot be joined, both versions are kept, one of them as a copy.
- Folders that a device should not sync, a size limit for files, and a pause switch.
- An admin page with a password, recovery codes and, if you want, an authenticator app.
- Backup, restore and export from the command line.

What is not in it:

- No end-to-end encryption. Whoever runs the server can read the notes on it.
- No sync while Obsidian is closed. On a phone, sync runs only while Obsidian is open.
- Settings, themes and plugins are not synced.
- One vault for each server.
- Old history is never removed, so the server's data only grows.
- The plugin is not in Obsidian's list of community plugins.
