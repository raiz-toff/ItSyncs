# The admin page

The admin page is the web page of your server. You open it in a browser, at the server's address, such as `https://my-server.my-net.ts.net`. It is for the owner of the server: whoever signs in can read every note.

How to sign in, and what to do when you cannot: [Sign in to the admin page](SIGN-IN.md).

Sync does not depend on the admin page. Devices sync whether you are signed in or not.

## The pages

| Page | What it is for |
| --- | --- |
| **Overview** | Where the server stands: whether every check is fine, what needs attention, a notice when a newer version of ItSyncs exists, your vault, and the button **Add a device** |
| **Devices** | Every connected device: its name, its vault, when it was last seen, its plugin version, with a mark when the plugin is older than the server. Here you add, rename and remove devices |
| **Vaults** | The vault of this server. **Restore to an earlier time** puts the whole vault back as it was, after making an undo point |
| **Decisions** | What waits for you: deletes the server paused because many files were deleted in one day, and changes somebody made directly in the server folder. Nothing is decided by waiting |
| **Conflicts** | Every file that has a conflict copy. Compare the two, and keep one: [Conflicts](CONFLICTS.md) |
| **Deleted files** | Every deleted file. Find one and restore it: [Deleted files](HISTORY.md#deleted-files) |
| **History** | Every version of every file. Read a version, compare it, put it back: [History](HISTORY.md) |
| **Alerts** | What the server told you, with the date: for example that the password was reset. Dismiss an alert when you have read it |
| **Health and backup** | The server's checks, and the steps to recover when something is wrong. To make a backup, use the command of [the backup guide](BACKUP-AND-UPDATES.md#1-back-up): this version has no backup button. The page says so, and shows the backup command that fits how your server runs under **Details for support**. The server keeps running while a backup is made |
| **Settings** | Sign-in (password, recovery codes, authenticator app, passkeys), the look of the page, **New versions**, and what the server was started with |

Where the page cannot do a thing, it says so, and says what works instead.

## Add a device

**Overview** or **Devices**, then **Add a device** and **Show code**. The page shows a QR code, a short code and a link. The code works once, and for 10 minutes. [Connect a device](CONNECT-A-DEVICE.md) has every step.

## What needs attention

The **Overview** shows it, and **Decisions** lists it. The two kinds:

- **Deletes to review.** Devices deleted more than 20 files in one day, so the server paused the deletes. Choose to delete the files or to restore them: [Many deletes at once](HISTORY.md#many-deletes-at-once).
- **Changes in the server folder.** Somebody changed, added or removed a file directly in the server's data, not through a device. The page asks whether the server should take the file as it is on the disk.

## New versions

The server never updates itself. It only tells you when a newer version of ItSyncs exists.

- **The notice.** When there is a newer version, the **Overview** says "ItSyncs 0.2.0 is available. You have 0.1.0.", under what needs attention. **What is new** opens the release at GitHub in a new tab. **How to update** shows the steps on the page, each line with a button that copies it. They are the steps of [Updating the server](BACKUP-AND-UPDATES.md#5-updating-the-server), and they fit how your server runs. For a server in Docker the page shows two ways, each with a sentence that says whom it is for: first the published image, then the build from the source. The button with the cross hides the notice until the next version.
- **Settings, New versions.** It says which version you have, whether a newer one exists, and when the server last checked. **Check now** asks at once. The switch **Check for new versions** turns the daily check off and on, with no restart. A notice you hid is still shown here.
- **"Could not reach GitHub."** The server has no way out to the internet, or GitHub did not answer. This is normal for a server without internet access, and sync is not affected: [Troubleshooting](TROUBLESHOOTING.md#settings-says-could-not-reach-github).
- **"Update check is off."** The switch is off, or the check was turned off where the server is started. Then the page shows no switch, and names the setting under **Details for support**.

A newer version is not counted under what needs attention: it can wait. What the check asks GitHub, and how to turn it off: [New versions](BACKUP-AND-UPDATES.md#new-versions).

## Find things fast

Press Ctrl+K (Cmd+K on a Mac) to find a page, a device or an action. Press `?` to see the keyboard shortcuts.

## The look

Under **Settings**, **Appearance**, you choose colours, light or dark, the space between lines, the size of the text, and less motion. The choice is kept in your browser only.

## Details for support

Codes, file names and commands are shown only under **Details for support**. Open it when you [report a problem](GET-HELP.md).
