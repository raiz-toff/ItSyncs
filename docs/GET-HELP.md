# Get help, and report a problem

Look first at [Troubleshooting](TROUBLESHOOTING.md). Many problems have their answer there.

To report a problem, open an issue: <https://github.com/raiz-toff/ItSyncs/issues>.

**For a security problem, do not open an issue.** Read [SECURITY.md](../SECURITY.md): it says how to report it in private.

## What to write

1. What you did.
2. What you expected.
3. What you saw, with the words on the screen.
4. The time it happened, and your time zone.
5. The versions: [Versions](VERSIONS.md#see-which-version-you-have) says where to find them.

## What to copy

### From the plugin: "Copy details for support"

1. In Obsidian, open the command palette (Ctrl+P, or Cmd+P on a Mac; on a phone, pull down from the top of a note).
2. Run **ItSyncs: Copy details for support**.
3. Paste the result into the issue.

The details hold codes, counts and times. They hold no names of files, no text of notes, no address of your server, no code and no token.

The same button is in the plugin's settings, under **Advanced**, **Details for support**.

### From the server: the last lines of the log

On the server's computer:

```sh
docker compose logs --tail 100
```

Read the lines before you post them. Take out what you do not want to show, such as the address of your server.

### From the admin page

Where the admin page reports a problem, it has a part named **Details for support**. Open it, and copy what it shows.

## While you wait

Nothing in a problem report asks you to delete anything. If sync does something you do not understand, pause sync on the device ([Pause](DEVICES.md#pause-sync-on-a-device)), and make a copy of the vault's folder. Waiting is always safe.

This is a small project. You get an answer as soon as someone can look at it.
