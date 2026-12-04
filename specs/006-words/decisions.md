# Decisions on the two wording reviews

Input: `TASK-001-REPLY.md` and `TASK-002-REPLY.md` (a wording review by another assistant). Each
row was checked against the code. This file says what was taken, what was changed, and what was
not taken and why. Rows about `admin-web`, `ui-admin`, `server-app` and `packages/plugin` are not
decided here: they are requests to those packages (section 4).

## 1. Taken as proposed, or nearly

| Proposal | What the plugin says now |
|---|---|
| "Needs you" becomes "Needs attention" | Done everywhere: status, panel, settings, activity. |
| One word for conflicts | "Conflict" and "conflict copy" (not "conflicting copy": shorter). |
| "the API" becomes "another app" | Done in a file's history. |
| `Can't sync yet` (unknown reason) becomes "Can't sync this file yet" | Done. |
| "A delete waits for approval" becomes "Delete waiting for approval" | Done. One wording in the prompt, the item and the activity line. |
| "server page" becomes "admin page" | Done in every text of the plugin. |
| "Two versions of ..." becomes "Conflict in ..." | Done. |
| A code this version does not know shows the raw code in the sentence | The sentence no longer holds the code. The code is under Details for support. |
| "This version is no text" | "This version is not text, so it can't be shown here." |
| `Review ${count}` is vague | "Review 1 conflict" / "Review 3 conflicts". |
| History has no loading state; pairing shows nothing while it waits | `historyWaitView`, `historyFailedView`, `PairingFacts.busy`, `ConflictListFacts.loading` are there. The plugin package must call them (section 4). |

## 2. Taken, with a better text

| Proposal | Why not as proposed | What it says now |
|---|---|---|
| "Missing on this device: rename was not accepted" | 47 characters is too long for a title on a phone, and a move to another folder is not a rename. | "Missing here: new name not accepted". The next step now names the other item to fix first. |
| "Sync stopped because this device was removed or disconnected." | The device does not know why. Rule 5: say only what the device knows. | "Sync stopped: the server no longer accepts this device. It may have been removed from the server's list of devices." |
| "Can't sync yet: update the plugin on your other devices" | A title says the state. The next step says what to do. | "Can't sync yet: older plugins can't read it", then "Update the plugin on your other devices." |
| "If this device has space, raise the file size limit under Advanced." | The setting is called "Largest file on this device". And a higher limit does not download the file at once, so the text must not promise it. | 'If this device has space, raise "Largest file on this device" in the settings, under Advanced. The file is then downloaded the next time it changes on the server.' |
| "Replace the note with the second copy and delete the extra file." | It loses the file's name, and a person must know which file is deleted. | 'The note gets the text of "x". Then "x" is deleted.' |
| "Devices cannot be renamed here. Ask the server owner ..." | The real cause is known: the server is older than the plugin. | "This server is older than the plugin and can't rename a device from here. Its owner can update the server, or rename this device on the admin page." |
| "Protocol version" becomes "Sync format"; "Last problem code" becomes "Last error" | "Format" sounds like a file format. "Error" alone is not shown (tone rule 2). | "Sync version", "Problem code", "Step code", "Status code", all under "Details for support". |
| "Code", "Hold", `held-local` in an item's details: hide or use plain labels | A person who helps needs the real code. It must only not look like a message. | The codes stay, under the caption "Details for support". The sentence above them says the same in plain words. |
| "Extra copy not removed" | "Old copy" is the name of this thing in the word list. | "Old copy not removed" stays. |
| "Waiting for the server" (activity line) | The line is about the past. The status "Waiting for the server" is about now. | "The server asked to wait". |
| "Sync check restarted" for `operation-id-reused` | It hides that something unexpected happened, which a person who reports it must know. | "Unexpected answer from the server" stays. |
| History errors need a next step | Some proposed steps promise what the product does not do ("Restore it from the Admin page to open it locally"). | Next steps that are true: "Try again after it has synced.", "Choose another version.", "The owner can look on the admin page." |
| An expired code is called a wrong code | The server gives one answer for both, so the plugin can't tell. | "That code does not match, or it has expired. ... Check it and type it again, or make a new code on the admin page." |

## 3. Not taken

| Proposal | Why |
|---|---|
| "Vault", "Device", "Skipped folder", "Conflict", "History" with a capital letter inside a sentence | English does not write common nouns so. It reads like a form. Names of things on the screen keep their capital only where they are a label a person looks for: "Needs attention", "Sync now", "Advanced". |
| "Connect device" for the plugin's "Connect to a server", "Connect" and "Connect again" | Seen from the device, a person connects to a server. "Connect device" is right on the admin page, where a device is added. |
| "Connect code" for the field "Code" | The admin page says "the code" and "Make a new code". Until it says "Connect code", a second name would confuse. |
| Remove "Scan its QR code" because the plugin shows none | The QR code is on the admin page and opens the plugin through its link. The sentence is true. |
| The "Starting" icon should turn | The icon turns only while work really happens (a rule of the design). "Starting" has words: "Sync is starting and has not checked anything yet." |
| A moving bar when the total is not known | The design draws no bar it can't fill, and says "The number of files is not known yet." The words are there, so it is not a silent wait. |
| A visible "Loading..." above every skeleton (`parts.ts`) | `parts.ts` is shared with the admin page, which this work does not change. The plugin's own waits have visible words. |
| "Check file permissions", "Check clipboard permissions", "Check disk space" | A phone user has no such controls, and the plugin does not know that this is the cause. |
| "Your files are safe" | "Kept on this device" says where. "Safe" is a promise. |
| "the main vault folder", "the vault root" | Not in the plugin's texts. |
| "HTTPS setup" becomes "the secure connection (HTTPS) settings" | Longer, and the owner searches for "HTTPS". |
| "If this stays" style phrases kept as they were | Changed to "If this lasts a day": "stays" was not English. (Not in the review; found while reading.) |

One row of the first review named a wrong file: "What it is" is given as `packages/admin-web/src/screens/settings.tsx:59`. That file has no such text. The text is in `devices.tsx:59`. Every text was found by its words, not by its line.

## 4. Requests to other packages

They are listed, each with file and line, in the report handed over with the branch `build/plugin-words`.
