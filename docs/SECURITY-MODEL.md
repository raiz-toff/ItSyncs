# Security model

This page says what ItSyncs protects, from whom, and what it does not protect. The end of the
page is a checklist for a safe setup.

## In one paragraph

Your notes live on a server that you run, and on your devices. The server keeps them safe from
strangers on the network, from a device you removed, and from a device that tries to reach a vault
that is not its own. The server does **not** hide your notes from whoever runs the server or holds
its disk or a backup: there is no end-to-end encryption. Whoever has the server's admin password,
the computer it runs on, or a backup file can read every note.

## Who is who

| Who | What they may do |
| --- | --- |
| **The owner** | Signs in to the admin page with the password. Adds and removes devices, reads every version of every note, restores, deletes. |
| **A paired device** | Reads and writes the one vault it was paired to. Reads the history of that vault. Changes its own name. Nothing else. |
| **The computer's administrator** | Everything. They can read the data folder, the logs and the control socket, and run `itsyncs` commands. |
| **A stranger on the network** | Can see that a server answers. Can try a password or a code, slowly. Nothing more. |

## What the server protects

- **Sign-in.** The password is kept only as a slow scrypt hash. Wrong tries are slowed down for each
  address and for the account. A session cookie is random, works only over HTTPS (or on the server's
  own computer), changes every hour, and ends after 12 hours unused or 7 days in any case.
  Changing the password ends every other session.
- **The first start.** No one can create the admin without the setup code. The server prints it in
  its log only. It works for 30 minutes and once.
- **Lost password.** Ten recovery codes, each good once. When all are lost, a code from the
  server's own computer (`reset-code`) works once, for 15 minutes.
- **Devices.** Each device has its own token (256 random bits, kept only as a hash). A token opens
  one vault. **Remove device** ends the token at once, also on a live connection. Pairing codes work
  once, for 10 minutes. The short code is refused after 5 wrong tries.
- **The admin page.** It loads only its own files and runs no script from anywhere else (Content
  Security Policy). It shows note names and texts as plain text, never as a page. Another website
  cannot make changes in it (the page sends a secret header; the server checks where a request comes
  from).
- **Files on the server's disk.** A path from a device never leaves the vault's folder. Names that
  Windows cannot hold are not written as plain files. A backup is checked before it is restored, and
  a restore never writes outside the folder you name.
- **Too much of anything.** Bodies, connections, uploads and requests have limits, for each device
  and for strangers. When the disk is nearly full, the server takes no new content and loses nothing.
- **What leaves the server.** One thing, and you can turn it off: once a day the server asks
  GitHub's public API which release of ItSyncs is the newest. The request names the program and
  nothing about your server, your devices or your notes, and GitHub sees the address it comes from.
  The server keeps only the version number of the answer, shows no text GitHub sent, and never
  updates itself. It contacts no other host and has no telemetry.
  [New versions](BACKUP-AND-UPDATES.md#new-versions) says how to turn it off.

## What it does not protect

- **The server's owner can read everything.** There is no end-to-end encryption. If you do not trust
  the computer or the person running the server, do not put notes on it.
- **A backup holds everything.** A backup file holds all notes, all history, the password hash, the
  device list and the server's own secret. With it, a thief can read every note and can try to guess
  the password offline. Keep backups as private as the notes themselves. The server makes them
  readable by their owner alone, but a copy you move elsewhere keeps only the protection you give it.
- **A device you still trust can do damage in its vault.** A paired device can change and delete
  notes in its vault, as sync must allow. The server keeps every old version, and holds back many
  deletes in one day for you to confirm, so you can undo it. A paired device can also fill the disk
  (there is no size limit for each vault yet).
- **Notes already on a lost device stay on it.** Removing the device stops it syncing. It cannot
  delete what is on it. Use a screen lock and disk encryption on your devices.
- **The token on a device.** The plugin keeps its token in Obsidian's local storage. Any other
  plugin in the same Obsidian can read it. Install only plugins you trust.
- **The computer the server runs on.** Anyone who is administrator there, or who can run `docker`
  commands, is as powerful as the owner.
- **Plain HTTP.** With `ITSYNCS_ALLOW_PLAIN_HTTP=yes` tokens and notes cross the network
  unencrypted. It is for a short trial on a network you control, never for real notes.

## Found by the security review of December 2026

- **A hostile server and the vault's hidden folders (finding S1): fixed, with limits.** A server
  could make a device write or move a file into a folder such as `.obsidian`, or try a path outside
  the vault. Two layers now stop it. The engine never writes or moves to a path an answer names that
  fails the path rules, is outside the synced set or cannot be held on the device. Below it, the
  vault adapter refuses, as a last check, every write or move to a hidden path, a name that stays on
  the device, or a path that leaves the vault, whatever the engine asks. The limits: the guard
  against a link (or a Windows short name) that leads out of the vault works only where the plugin
  gives the adapter the disk's real path (`realPath`), which the Obsidian plugin does not do yet; and
  no simulator run plays a hostile server, so the tests are unit and end-to-end tests. Keep
  connecting devices only to a server you run yourself, at an address you typed or scanned from your
  own admin page.

## Safe setup checklist

1. Run the server with Docker and the `compose.yaml` of [the install guide](INSTALL-DOCKER.md). Keep the port line as it is
   (`127.0.0.1:8080:8080`), so only programs on the same computer reach it.
2. Give it an HTTPS address ([HTTPS for the server](HTTPS.md)), and write that address in
   `ITSYNCS_PUBLIC_URL`. Never use plain HTTP for real notes.
3. Put in `ITSYNCS_TRUSTED_PROXIES` only the address your HTTPS program comes from. Leave the
   value in `compose.yaml` as it is when you use that file.
4. Finish the first start within 30 minutes, from your own browser. Choose a long password
   (12 characters or more; a sentence is good) that you use nowhere else.
5. Save the 10 recovery codes on paper or in a password manager, away from the server.
6. Connect devices only with codes you made on your own admin page. Never open a pairing link
   someone else sent you.
7. When a device is lost, open **Devices** and choose **Remove device** at once.
8. Make [backups](BACKUP-AND-UPDATES.md#1-back-up) and keep them where only you can read them.
9. Keep the computer that runs the server updated, and do not give other people `docker` or
   administrator rights on it.
10. If the server must be reachable from the internet, prefer a private network such as Tailscale
    over opening a port on your router.
