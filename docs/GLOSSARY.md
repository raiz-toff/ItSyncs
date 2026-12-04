# Words

ItSyncs uses one word for one thing, in the plugin, on the admin page and in these guides.

## Sync

| Word | What it means |
| --- | --- |
| **Vault** | One set of notes. Obsidian's own word |
| **Device** | A computer, a phone or a tablet with Obsidian |
| **Connect** | To link a device to a server, once, with a code. The opposite is **Disconnect** |
| **Code** | What you type or scan to connect a device. The admin page makes it. It works once, for 10 minutes |
| **Change** | An edit that is not on the server yet. A change is **sent** |
| **Download** | To get a file from the server onto a device |
| **Synced** | At the last check, everything this device syncs was the same on the device and on the server |
| **Check of all files** | The device compares every file with the server. It happens at the first sync, and after a long time away. It deletes nothing |
| **Pause** | To stop sync on one device until you resume it |

## Files and their past

| Word | What it means |
| --- | --- |
| **Version** | The content of a file at one moment |
| **History** | The versions of one file over time, kept on the server |
| **Activity** | The list of what sync did on a device, newest first |
| **Conflict** | A file that was changed in two places, where the changes could not be combined |
| **Conflict copy** | The extra file a conflict makes, beside the original. Both versions are kept |
| **Auto-merged** | Two versions that the server combined by itself, because that was safe |
| **Old copy** | A file on a device whose file on the server was deleted or moved earlier |
| **Trash** | Where a deleted file goes on a device |
| **Deleted files** | The page of the admin page that lists every deleted file. Each can be restored |
| **Delete waiting for approval** | A delete the server paused, because many files were deleted in one day. The owner decides |
| **Undo point** | What the server keeps so that a restore of the whole vault can be undone |

## What a device leaves out

| Word | What it means |
| --- | --- |
| **Skipped folder** | A folder that is not synced on one device. To **skip** deletes nothing |
| **Not on this device** | A file the server has and this device does not, with the reason |
| **Largest file on this device** | The size limit of one device. A larger file is not downloaded there |
| **Needs attention** | The list of files that wait for a choice of yours |

## The server

| Word | What it means |
| --- | --- |
| **Server** | The program that keeps your notes and passes changes between your devices |
| **Admin page** | The web page of the server |
| **Owner** | The person who runs the server and signs in to the admin page |
| **Server folder** | The folder on the server that holds the vault as plain files |
| **Data folder** | Everything the server keeps: the server folder, the history, the list of devices, the admin's account |
| **HTTPS front** | The program in front of the server that gives it an address starting with `https`, such as Tailscale or Caddy |
| **Server paused sync** | The server stopped syncing and waits for its owner |
| **Backup** | One file with everything the server keeps. It can be brought back |
| **Export** | Your notes written out as ordinary files, to keep or to leave with |

## Signing in

| Word | What it means |
| --- | --- |
| **Setup code** | The code of the first start. The server prints it in its log |
| **Recovery code** | One of 10 codes that stand in for a forgotten password or a lost authenticator app. Each works once |
| **Authenticator app** | An app on your phone that shows a 6-digit code for signing in |
| **Passkey** | A way to sign in with your fingerprint, face or screen lock, without the password |
| **Code from the server** | A code the command `reset-code` makes, for when every other way in is lost |

## For help

| Word | What it means |
| --- | --- |
| **Details for support** | Codes, counts and times that you copy for whoever helps you. They hold no text of your notes |
