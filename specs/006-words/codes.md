# Every code the plugin can show: the text, and the next step

A person never reads a code. For each code the plugin can show there is a plain sentence and a next
step. The code itself stands only under **Details for support**, which a person opens and copies
for whoever helps them.

- **Code** is what the engine, the server or the plugin itself reports. `a: b` is code `a` with the
  reason `b`.
- **Title** is the short label: the status line, the item's title, or the line of the Activity list.
- **Text** says what happened and what is kept.
- **Next step** says what to do, or that there is nothing to do.
- File names in the table are examples.

The table below is built from the code by `packages/ui/test/words.test.ts`. That test fails when
the table and the texts differ, when a code has no text of its own, when a sentence shows a code,
and when the list of codes in the interface differs from the list in the engine, the path rules,
the server or the plugin's host. So a new code can't reach a person as a raw code without a test
failing first.

To write the table again after a text changed: `npm run build`, then run the test once with
`ITSYNCS_WRITE_WORDS=1`.

A code the plugin does not know (from a newer engine or server) gets the row "a code this version
does not know": a calm sentence, "Update the plugin", and the code under Details for support.

## The table

<!-- table: start (built by packages/ui/test/words.test.ts) -->

### Sync status

| Code | Title | Text | Next step |
|---|---|---|---|
| `not-connected` | Not connected | This vault is not connected to a server yet. Your files are on this device only. Nothing is sent. | Connect to a server to start syncing. |
| `starting` | Starting | Sync is starting and has not checked anything yet. Your files are on this device as you left them. | Nothing to do. |
| `synced` | Synced | At the last check, everything this device syncs was the same here and on the server. Nothing is waiting to be sent, and nothing needs attention. | Nothing to do. |
| `syncing` | Syncing | This device is checking with the server, or a change is being sent or received. Each change stays on this device until the server has confirmed it. | Nothing to do. You can keep writing. |
| `offline` | Offline | The server does not answer. It may be off, or this device may have no connection. Your files are on this device, and what you write stays here until it is sent. | Nothing to do. This device tries again by itself. You can keep writing. |
| `update-app` | Update needed | Sync stopped: this plugin and the server use versions that do not work together. Your files and unsent changes are kept on this device. | Update the plugin. If it is up to date, ask the server's owner to update the server. |
| `pair-again` | Connect again | Sync stopped: the server no longer accepts this device. It may have been removed from the server's list of devices. Your files and unsent changes are kept on this device. | Connect this device again. |
| `report-problem` | Sync stopped | Sync stopped because of an unexpected problem. Your files and unsent changes are kept on this device. | Copy the details and report the problem. |
| `ask-owner-to-confirm-device` | Waiting for the owner | The server was restored from a backup. Its owner must confirm this device before sync continues. Your files and unsent changes are kept on this device. | Nothing to do here. If you are the owner, open the admin page. This device tries again by itself. |
| `wait-for-owner` | Server paused sync | The server has paused sync. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `wait-and-retry` | Waiting for the server | The server asked this device to try again later. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `resolve-blocked-items` | 1 item needs attention | 1 item on this device needs attention. Each item below says what is kept, and where. | Look at the items under Needs attention. |
| `review-held-items` | 1 item needs attention | 1 item on this device needs attention. Each item below says what is kept, and where. | Look at the items under Needs attention. |
| `review-missing-items` | 1 item needs attention | 1 item on this device needs attention. Each item below says what is kept, and where. | Look at the items under Needs attention. |
| `check-server` | Can't confirm yet | This device could not confirm that it is up to date. Your files and unsent changes are kept on this device. | Choose Sync now. If this lasts, test the connection and tell the server's owner. |
| `pair-again, identity-conflict` | Connect again | Sync stopped: the server knows a newer copy of this device. This happens after a backup is restored, or after the app is copied to another device. Your files and unsent changes are kept on this device. | Connect this copy again. |
| `a code this version does not know` | Sync needs attention | Sync reports a problem that this version of the plugin does not know. The plugin changes no file because of it. | Update the plugin. If that does not help, copy the details and report the problem. |
| `check of all files: first-sync` | Checking files, 1 of 2 | First sync. Every file on this device is compared with the server. The check deletes nothing. If this device has text that the server never had, both versions are kept. | Nothing to do. You can close Obsidian: the check continues next time. |
| `check of all files: away-long` | Checking files, 1 of 2 | This device was away for a long time, so every file is compared with the server. Deletes and renames made here that the server had not received are not sent. The check deletes nothing. If this device has text that the server never had, both versions are kept. | Nothing to do. You can close Obsidian: the check continues next time. |
| `check of all files: server-restored` | Checking files, 1 of 2 | The server was restored, so every file is compared with it. Deletes and renames made here that the server had not received are not sent. The check deletes nothing. If this device has text that the server never had, both versions are kept. | Nothing to do. You can close Obsidian: the check continues next time. |
| `check of all files: data-lost` | Checking files, 1 of 2 | The sync data on this device was reset, so every file is compared with the server. Deletes and renames made here that the server had not received are not sent. The check deletes nothing. If this device has text that the server never had, both versions are kept. | Nothing to do. You can close Obsidian: the check continues next time. |
| `check of all files: unknown` | Checking files, 1 of 2 | Every file on this device is compared with the server. Deletes and renames made here that the server had not received are not sent. The check deletes nothing. If this device has text that the server never had, both versions are kept. | Nothing to do. You can close Obsidian: the check continues next time. |
| `wait-for-owner: restore-suspected` | Server paused sync | The server paused sync, because it may have been restored from a backup. Its owner must confirm that. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `wait-for-owner: wrong-volume` | Server paused sync | The server paused sync, because the place where it keeps its files looks wrong or empty. A disk may be missing. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `wait-for-owner: journal-unusable` | Server paused sync | The server paused sync, because it can't read its history. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `wait-for-owner: rebuild-running` | Server paused sync | The server paused sync while it rebuilds its history. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `wait-for-owner: sequence-exhausted` | Server paused sync | The server paused sync. It needs maintenance by its owner. Your files and unsent changes are kept on this device. | Tell the server's owner. This device tries again by itself. |
| `wait-for-owner: plain-file-pending` | Server paused sync | The server paused this vault while it finishes an earlier change to the vault's files. Your files and unsent changes are kept on this device. | Nothing to do here. This device tries again by itself. If this lasts a day, tell the server's owner. |
| `server says: setup-first` | Set up the server first | The server answers, but it accepts no changes until its owner has chosen a password. Your files and unsent changes are kept on this device. | If you are the owner, open the admin page and follow the steps there. Sync then starts by itself. |
| `server says: rate-limited` | Server asks to wait | The server got too many requests from this address in a short time, so it refuses some. Your files and unsent changes are kept on this device. | Nothing to do. This device tries again by itself, usually within a minute. |
| `disk-full` | Device full: sync paused | This device is full. A file from the server has no room in the vault, so sync is paused. Nothing is lost. Your files and unsent changes are kept on this device, and what you write is sent later. If you delete or rename files meanwhile, you may be asked about them. | Free some space: empty the trash, or remove files or apps you do not need. Do not clear Obsidian's own data, because unsent changes are kept there. Sync goes on by itself. |

### Items

| Code | Title | Text | Next step |
|---|---|---|---|
| `path-collision` | Can't sync yet: name already used | "notes/plan.md" can't be synced, because its name clashes with another file or folder in the vault. Names that differ only in capital letters count as the same. Your file stays on this device. | Rename or move one of the two. |
| `path-rejected` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. Your file stays on this device. | Rename the file, or move it to another folder. |
| `not-representable` | Can't sync yet: older plugins can't read it | The change to "notes/plan.md" can't be kept in a form that older plugin versions read. Your file stays on this device. | Update the plugin on your other devices. If this lasts, tell the server's owner. |
| `verification-failed` | Can't download yet | "notes/plan.md" arrived damaged and was not saved. Nothing on this device was replaced. | This device tries again when it syncs. If this lasts a day, tell the server's owner. |
| `local-obstacle` | Can't save here yet: something is in the way | "notes/plan.md" from the server can't be saved here, because another file or folder on this device is in the way. Nothing on this device was replaced. | Rename or move what is in the way. This device then tries again by itself. |
| `local-obstacle, at the new place` | Can't move yet: a file is in the way | The server moved "notes/plan.md" to "notes/new.md", but this device has another file there. Both files stay where they are on this device. | Rename or move your "notes/new.md". |
| `path-rejected: outside-synced-set` | Can't sync yet: folder is not synced | "notes/plan.md" is in a place that is never synced: Obsidian's own settings and trash, and files or folders whose name starts with a dot. Your file stays on this device. | Move it to another folder if you want it synced. |
| `path-rejected: empty-path` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The name is empty. Your file stays on this device. | Rename the file, or move it to another folder. |
| `path-rejected: path-too-long` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The folders and the name together are longer than 1,024 characters. Your file stays on this device. | Rename the file, or move it to another folder. |
| `path-rejected: control-character` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The name or a folder has a character that can't be seen, such as a tab. Your file stays on this device. | Rename the file, or move it to another folder. |
| `path-rejected: not-unicode` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The name or a folder has a broken character. Your file stays on this device. | Rename the file, or move it to another folder. |
| `path-rejected: escapes-vault` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The name or a folder has a backslash, starts with a drive letter, or is only "." or "..". Your file stays on this device. | Rename the file, or move it to another folder. |
| `path-rejected: invisible-name` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The name or a folder has nothing that can be seen but dots. Your file stays on this device. | Rename the file, or move it to another folder. |
| `path-rejected: name-too-long` | Can't sync yet: name or folder not accepted | "notes/plan.md" can't be synced, because the server does not accept its name or its folder. The name or a folder is longer than 255 bytes. That is 255 plain Latin letters, and fewer of other letters. Your file stays on this device. | Rename the file, or move it to another folder. |
| `blocked: a code this version does not know` | Can't sync this file yet | "notes/plan.md" can't be synced, for a reason this version of the plugin does not know. The plugin changes no file because of it. | Update the plugin. If that does not help, copy the details and report the problem. |
| `held-local` | Old copy kept on this device | The server deleted or moved "notes/plan.md" earlier, and this device still had that old copy. The copy stays on this device and is not sent. | Keep it, or remove this copy. If you keep it, it stays in this list. If you edit it, it syncs as a new file. |
| `held-local, ten or more` | 12 old copies kept on this device | The server deleted or moved these files earlier, and this device still had the old copies. The copies stay on this device and are not sent. | Keep them, or remove the copies. Those you keep stay in this list. |
| `missing` | Missing on this device | "notes/plan.md" is gone from this device, and Obsidian reported no delete. Another app or the system may have removed or renamed it. This device sent no delete for it. | Download it again, or leave it. If you leave it, it stays in this list. To delete it everywhere, download it again and then delete it in Obsidian. |
| `missing: move-refused` | Missing here: new name not accepted | "notes/plan.md" is gone from this device, and the server did not accept the new name or folder you gave it. This device sent no delete for it, and the server keeps the file. | This file has a second item in this list, which starts with "Can't sync yet". Do what it says first. After that, the file can be downloaded again. |
| `missing: excluded` | Missing here: in a skipped folder | "notes/plan.md" is gone from this device, and the server now keeps it in a folder that is skipped here. This device sent no delete for it, and the server keeps the file. | Sync that folder here again to get the file, or leave it. |
| `delete-held` | Delete waiting for approval | The server paused the delete of "notes/plan.md" and asks its owner first. When the server answered, the file was not deleted. | Nothing to do here. If you are the owner, open the admin page. |
| `delete-held, ten or more` | 12 deletes waiting for approval | The server paused the delete of 12 files and asks its owner first. When the server answered, the files were not deleted. | Nothing to do here. If you are the owner, open the admin page. |
| `not on this device: quarantine` | Name not allowed on this device | "notes/plan.md" can't be saved on this device, because its name is not allowed here. It was not saved here, and nothing was deleted. | To get it here, rename it on another device. |
| `not on this device: placeholder` | Too large for this device | "notes/plan.md" is larger than the limit of this device. It was not downloaded here, and nothing was deleted. | If this device has space, raise "Largest file on this device" in the settings, under Advanced. The file is then downloaded the next time it changes on the server. |
| `not on this device: excluded` | In a skipped folder | "notes/plan.md" is in a folder that is skipped on this device. Skipping a folder deletes nothing. A copy that is already here stays. | Change skipped folders, if you want it here. |

### Activity

| Code | Title | Text | Next step |
|---|---|---|---|
| `blocked-item` | Can't sync yet | "notes/plan.md" can't be synced yet. Nothing was deleted or replaced. | Look under Needs attention for what to do. |
| `held-item` | Old copy kept | "notes/plan.md" was deleted or moved on the server earlier. The old copy stays on this device. | Choose what to do under Needs attention. |
| `kept-copy` | Kept here, not sent | "notes/plan.md" was deleted on the server while this device did not sync it. The copy here is kept and is not sent. | To put it back on the server, choose Send to the server, or edit the file. |
| `missing-item` | Not downloaded | "notes/plan.md" can't be downloaded to this device now. Nothing was changed, and the server keeps the file. | Look under Needs attention for what to do. |
| `move-stale` | Move not applied | "notes/plan.md" was moved or deleted elsewhere first, so your move was not applied. This device follows the server. | Look at the file where it is now. |
| `moved-out-of-synced-set` | No longer synced here | "notes/plan.md" is now in a place that is not synced, so this device asks the server to delete its copy. Your file stays on this device. | To undo it, move the file back: it then syncs as a new file. |
| `operation-id-reused` | Unexpected answer from the server | The change to "notes/plan.md" is kept, and every file is compared with the server again. | Copy the details and report the problem. |
| `protocol-error` | The server's answer was not understood | The change to "notes/plan.md" stays on this device. | Copy the details and report the problem. |
| `retry-later` | The server asked to wait | The server can't accept this change now. It stays on this device and is tried again. | If this lasts a day, tell the server's owner. |
| `stop-update` | Sync stopped: update needed | The plugin and the server use versions that do not work together. Your files and unsent changes are kept. | Update the plugin. |
| `stop-pair-again` | Sync stopped: connect again | The server no longer accepts this device. Your files and unsent changes are kept. | Connect it again. |
| `stop-report` | Sync stopped | Sync stopped because of an unexpected problem. Your files and unsent changes are kept. | Copy the details and report the problem. |
| `conflict-copy` | Conflict: both versions kept | "notes/plan.md" was changed in two places, and the changes could not be combined. Both versions are kept. | Compare them when you have time. |
| `merged` | Auto-merged | Two versions of "notes/plan.md" were combined. The version from this device is in the file's history. | Look at the file to check it. |
| `revived` | File brought back | "notes/plan.md" was deleted on another device and changed here. The change was kept, so the file is back. | Delete it again if you do not want it. |
| `delete-stale` | Delete not applied | "notes/plan.md" was changed elsewhere, so your delete was not applied. The file comes back to this device. | Delete it again if you do not want it. |
| `delete-held` | Delete waiting for approval | The server paused the delete and asks its owner first. When it answered, nothing was deleted. Nothing to do here. | The owner decides on the admin page. |
| `matched-history` | Older version updated | This device had an older version of "notes/plan.md". It was updated. The server has the older version in its history. | Nothing to do. |
| `sent` | Change sent | The server confirmed the change to "notes/plan.md". | (an ordinary event: nothing to do) |
| `received` | Change received | "notes/plan.md" was updated from the server. | (an ordinary event: nothing to do) |
| `full-check-started` | Check of all files started | Every file is compared with the server. The check deletes nothing. | Nothing to do. |
| `full-check-finished` | Check of all files finished | Every file was compared with the server. The check deleted nothing. | Nothing to do. |
| `restored-by-owner` | Restored by the owner | "notes/plan.md" was put back to an earlier version on the server. Text here that the server never had is kept as a conflict copy. | Look at the file. |
| `partial-file-kept` | Unfinished file kept as a copy | Obsidian closed while "notes/plan.md" was being written. What was there is kept as a conflict copy. | Compare the two when you have time. |
| `file-too-large` | Too large to sync | "notes/plan.md" is too large to send from this device. It stays here as it is. | Nothing to do. |
| `file-unreadable` | File can't be read | "notes/plan.md" can't be read on this device, so it is not synced. It stays here as it is. | Check that the file opens. |
| `file-name-clash` | Same name as another file | "notes/plan.md" has the same name as another file here, apart from capital letters, so it is not synced. Both files stay on this device. | Rename one of them. |
| `file-folder-clash` | Same name as another folder | "notes/plan.md" is in a folder that has the same name as another folder here, apart from capital letters, so it is not synced. Both folders stay on this device. | Rename one of them. |
| `file-recovered` | File kept under another name | A file was kept as "notes/plan.md", because another file had taken its place. Nothing was lost. | Look at both files. |
| `held-item: not-confirmed` | Old copy not removed | "notes/plan.md" was kept, because the server could not be asked. | Try again when this device is online. |
| `missing-item: move-refused` | Not downloaded | "notes/plan.md" can't be downloaded now, because the server did not accept its new name. Nothing was changed. | Look under Needs attention and fix the name first. |
| `missing-item: excluded` | Not downloaded | "notes/plan.md" can't be downloaded now, because the server keeps it in a folder that is skipped on this device. Nothing was changed. | Sync that folder here again to get it. |
| `retry-later: quota` | The server asked to wait | The vault reached its storage limit on the server. The change stays on this device and is tried again. | Tell the server's owner. |
| `retry-later: copy-path-exhausted` | The server asked to wait | The server found no free name for a conflict copy. The change stays on this device and is tried again. | Rename or move files in that folder. |
| `retry-later: commit-recheck-exhausted` | The server asked to wait | The server was busy with the same file. The change stays on this device and is tried again. | Nothing to do. |
| `retry-later: sequence-exhausted` | The server asked to wait | The server needs maintenance by its owner. The change stays on this device and is tried again. | Tell the server's owner. |
| `a code this version does not know` | Sync needs attention | Sync reports something that this version of the plugin does not know. The plugin changes no file because of it. | Update the plugin. |

### Connecting

| Code | Title | Text | Next step |
|---|---|---|---|
| `code-expired` |  | This code has expired. Nothing on this device was changed. | Make a new code on the admin page. |
| `code-wrong` |  | That code does not match, or it has expired. Nothing on this device was changed. | Check it and type it again, or make a new code on the admin page. |
| `code-used` |  | This code was already used. Nothing on this device was changed. | Make a new code on the admin page. |
| `too-many-tries` |  | There were too many tries, so this code no longer works. Nothing on this device was changed. | Make a new code on the admin page. |
| `no-network` |  | This device has no network connection. Nothing on this device was changed. | Connect it to a network and try again. |
| `not-found` |  | No server answers at "https://home.example.net". Nothing on this device was changed. | Check the address, and that the server is running. |
| `not-our-server` |  | Something answers at this address, but it is not ItSyncs. Nothing on this device was changed. | Check the address. |
| `certificate` |  | A secure connection to the server could not be made. Nothing on this device was changed. | Ask the server's owner to check its HTTPS setup. |
| `not-secure` |  | This address starts with "http", which is not secure. Nothing on this device was changed. | Use the address that starts with "https". |
| `version` |  | This plugin and the server use versions that do not work together. Nothing on this device was changed. | Update the plugin, or ask the owner to update the server. |
| `server-paused` |  | The server has paused sync for now. Nothing on this device was changed. | Try again later. |
| `setup-first` |  | The server is not set up yet. Nothing on this device was changed. | Open the server's address in a browser, choose a password there, and try again. |
| `rate-limited` |  | The server got too many requests from here in a short time. Nothing on this device was changed. | Wait a minute and try again. The code is still good. |
| `unknown` |  | Connecting did not work, for a reason this version of the plugin does not know. Nothing on this device was changed. | Copy the details and report the problem. |

### Connection test

| Code | Title | Text | Next step |
|---|---|---|---|
| `answers` | The server answers: Does not work | Check the address, this device's network, and that the server is running. | Your files are not affected. |
| `secure` | The connection is secure: Does not work | Ask the server's owner to check its HTTPS setup. | Your files are not affected. |
| `our-server` | It is the right kind of server: Does not work | Something else answers at this address. Check the address. | Your files are not affected. |
| `versions` | The versions work together: Does not work | Update the plugin, or ask the owner to update the server. | Your files are not affected. |

### History

| Code | Title | Text | Next step |
|---|---|---|---|
| `offline` |  | The server can't be reached. The history is kept on the server. | Try again when this device is online. |
| `not-supported` |  | This server is older than the plugin and can't show a file's history here. | Its owner can update the server, or open the history on the admin page. |
| `refused` |  | The server did not send the history now. | Try again later, or open the admin page. |
| `not-synced` |  | "notes/plan.md" is not synced yet, so the server has no history of it. | Try again after it has synced. |
| `no-note` |  | History is shown for the note that is open. | Open a note first. |
| `restore: not-text` |  | Not possible here: the plugin can restore only a note's text. | The owner can restore other files on the admin page. |
| `restore: not-here` |  | Not possible here: the file is not on this device. | The owner can restore it on the admin page. |
| `restore: waits` |  | Not possible now: this note has changes that are not on the server yet. | Try again after it has synced. |
| `restore: changed` |  | "notes/plan.md" changed while you were looking, so nothing was restored. | Your text is kept. |

### Choices

| Code | Title | Text | Next step |
|---|---|---|---|
| `remove: not-confirmed` |  | Can't check with the server now, so nothing was removed. | Try again when this device is online. |
| `remove: needs-server` |  | Not possible now: this device must ask the server first, and it can't reach it. | Try again when this device is online. |
| `keep one: not-confirmed` |  | Not possible now: the server could not be asked whether it has both versions. | Keep both, or try again when this device is online. |
| `keep one: changed` |  | Not possible now: one of the two files changed on this device and is not on the server yet. | Keep both, or try again after it has synced. |
| `keep one: open-in-editor` |  | Not possible now: "notes/plan.md" is open in the editor. | Close it, then try again. |
| `keep one: not-text` |  | Not possible here: only a note's text can be kept this way. | Open both files, and delete the one you do not want in Obsidian. |
| `keep one: stale` |  | "notes/plan.md" or its conflict copy changed meanwhile, so nothing was done. | Both versions are kept. |
| `rename device: offline` |  | Can't reach the server now, so the name was not changed. | Try again when this device is online. |
| `rename device: not-supported` |  | This server is older than the plugin and can't rename a device from here. | Its owner can update the server, or rename this device on the admin page. |
| `rename device: refused` |  | The server did not accept the name now, so it was not changed. | Try again later. |
| `skip folder: not-skippable` |  | This folder can't be skipped: it is never synced, or its name is not allowed. | Choose another folder. |

<!-- table: end -->

## Codes that have no text of their own, by design

- The server's refusal codes (`version-unsupported`, `not-authorized`, `device-suspended`,
  `identity-conflict` and the others of `REJECTION_CODES`): the engine turns each into a next step,
  and the next step has the text. The code is the "Problem code" under Details for support.
- The file and hold identifiers: only under Details for support.
