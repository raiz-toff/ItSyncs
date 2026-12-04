# Empty, loading and failed: every list and screen of the plugin

No blank area, and no wait without words. "UI" is `packages/ui`. "Plugin" is `packages/plugin`,
which decides when a view is shown.

| List or screen | Nothing there | Loading or waiting | Failed |
|---|---|---|---|
| Sync panel, not connected | "Not connected. Your files stay on this device only." and the button "Connect to a server". | - | - |
| Sync panel, before the first report | "Starting. Your files are as you left them." No list is shown, because none is known to be complete. | The same. | - |
| Sync panel, nothing to list | The status stands in the middle: "Everything is synced", when it was last checked, "You can close Obsidian." | "Syncing. You can keep writing." With a number when changes wait. | Each stopped state has a title, what is kept, a next step and one button (see `codes.md`). |
| Needs attention | In the panel the status says it. On its own: "Nothing needs attention." | A choice at work says "Checking with the server…" or "Downloading…" beside the item. | "Can't check with the server now, so nothing was removed. Try again when this device is online." |
| Not on this device | The group is not shown when it is empty. | - | - |
| Activity | "No activity yet. What sync does is listed here." | - (the list is kept on the device) | - |
| Check of all files | - | "Checking files, 2,140 of 8,312", or "Checking all files" and "The number of files is not known yet." No bar is drawn that can't be filled. | - |
| Large file | - | "Uploading plan.pdf, 40%" with a bar. | "Can't download yet. It arrived damaged. Nothing here was replaced." |
| Connect, steps 1 and 2 | - | "Asking the server…" under the lead, and the button can't ask twice (`PairingFacts.busy`). **The plugin does not set `busy` yet.** | One sentence for each of 14 problems, each with "Nothing on this device was changed." and a next step. |
| Connect, first sync | - | "First sync", the files counted, "Keep using Obsidian, or close it." | The status takes over. |
| Connection test | "Not tried" for a step that was not reached. | "Checking" | "Does not work", with what to do under the step. |
| File history | "No history was found for this file." / "History is shown for the note that is open. Open a note first." | `historyWaitView`: the file's name, "Loading the history…", three rows. **The plugin does not show it yet: it waits with nothing on screen.** | `historyFailedView`: why, and "Try again". **The plugin shows a notice instead today.** |
| Older versions | - | "Show older versions" is the button. No words while the next page loads (plugin). | A notice (plugin). |
| A version's content | - | Nothing while it loads (plugin). | "This version is not text, so it can't be shown here." / "too large to show here." / "The server no longer keeps the content of this version. Choose another version." |
| Conflicts list | "No conflicts. When a file is changed in two places and the changes can't be combined, both versions are kept and listed here." | "Looking for conflicts…" (`ConflictListFacts.loading`). **The plugin does not set it yet.** | "The server could not be asked, so only the conflict copies this device made are listed." |
| Conflict view | "One of the two is no longer in this vault." / "The two are now the same. Both are kept." | - | A choice that can't be made says why under the buttons. |
| Skipped folders | "No folders are skipped. Skipping deletes nothing." | - | "There is no folder of this name in the vault now. Nothing is skipped under it." |
| Settings, not connected | The status row and "Connect to a server". No empty groups. | - | - |
| Delete waiting for approval | Not shown when none waits. | "Nothing to do here. There is no time limit." | - |
