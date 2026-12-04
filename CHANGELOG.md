# Changelog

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
