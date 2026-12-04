# Security

## Report a security problem

Please do not open a public issue for a security problem.

Report it in private on GitHub: open <https://github.com/raiz-toff/ItSyncs/security/advisories/new>, or go to the **Security** tab of the repository and choose **Report a vulnerability**. Only the maintainers see the report.

Please say:

- what the problem is, and what someone could do with it;
- the version (the plugin's version is in Obsidian's settings; for the server, run `docker exec itsyncs itsyncs data-version`: its last line names it);
- the steps to see it, if you have them.

This is a small project. You get an answer as soon as someone can look at it. Please give us time to fix the problem before you tell others about it.

Only the newest version gets fixes.

## What is protected, and what is not

The full text is in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). In short:

**Protected**

- Strangers on the network cannot read or change notes. They can only try a password or a code, and wrong tries are slowed down.
- Each device has a token of its own, which opens one vault. When you remove a device, its token stops working at once.
- The password is kept only as a slow hash. Ten recovery codes, each good once, are the way back in.
- The first start needs a setup code that the server prints in its own log only.
- The admin page loads no script from anywhere else, and shows notes as plain text.
- A device cannot make the server write outside the folder of its vault.

**Not protected**

- **There is no end-to-end encryption.** Whoever runs the server, is administrator on its computer, or has a backup file can read every note.
- A backup file holds everything: all notes, all history, the password hash and the server's secret. Keep it as private as the notes.
- A device that is still connected can change and delete notes in its vault, as sync must allow. The server keeps old versions, so you can undo it.
- Notes that are already on a lost device stay on it.
- The plugin keeps its token in Obsidian's local storage. Other plugins in the same Obsidian can read it.
- Over plain HTTP, tokens and notes cross the network unencrypted.
- A server you do not run yourself is not safe to connect to. The known weaknesses are listed in the security model.

## Safe setup, in six lines

1. Use the `compose.yaml` of [the install guide](docs/INSTALL-DOCKER.md), and keep its port line `127.0.0.1:8080:8080`.
2. Give the server an HTTPS address (Tailscale, Caddy or the proxy of your NAS), and never use plain HTTP for real notes.
3. Choose a long password that you use nowhere else, and save the ten recovery codes away from the server.
4. Connect devices only with codes from your own admin page, and remove a lost device there at once.
5. Make backups, and keep them where only you can read them.
6. Keep the server's computer updated, and give nobody else `docker` or administrator rights on it.
