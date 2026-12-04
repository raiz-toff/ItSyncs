# The words of the plugin

One name for one idea, in every text a person sees in the Obsidian plugin. The words live in
`packages/ui/src/device/text.ts` and its neighbours. `packages/ui/test/words.test.ts` fails when a
text breaks this list.

Many users do not have English as their first language. Short, plain words win.

## 1. The word list

| Idea | The one name | Not used | Why |
|---|---|---|---|
| A file changed in two places, and the changes could not be combined | **Conflict** | "two versions kept", "files with two versions" as a name | It is the word people search for, and the admin page already says "Conflicts". The calm part moves into the sentence after it: "Both versions are kept." |
| The extra file a conflict makes | **Conflict copy** | "second copy", "conflicting copy", "conflicted copy" | Shorter than "conflicting copy", and it says what made the file. "Second copy" did not say why the file is there. |
| One side of a conflict, or one entry of a file's history | **Version** | "revision", "copy" for content | "Copy" is a file. "Version" is content. |
| Two versions combined by the server | **Auto-merged**, explained as "combined" | "merge" alone in a sentence | The label is short and known. The sentence under it uses the plain word "combined". |
| A local file whose server file was deleted or moved | **Old copy** | "held item", "held copy" | Says what it is to the person. |
| This computer, phone or tablet | **This device** / **device** | "this phone", "client", "this copy" | One word on desktop and phone. |
| The set of notes | **Vault** | "notes folder" | Obsidian's own word. |
| A folder not synced on this device | **Skipped folder**; the verb is **skip**; the way back is **sync here again** | "excluded", "ignored", "not synced here" as a name | Plain, and "skip" does not sound like "delete". |
| A file the server has and this device does not | **Not on this device** | "left out", "excluded" | Says where, not why. Each item then says why. |
| The versions of one file over time | **History** | "journal", "log", "versions list" | |
| What sync did, newest first | **Activity** | "record", "log", "events" | "History" is a file's past. "Activity" is what sync did. They are never mixed. |
| Where deleted files go | **Trash** | "recycle bin", "bin" | The word of Obsidian, macOS, Linux and phones. |
| The list of things a person must decide | **Needs attention** | "Needs you" | Natural English, and the common wording in other products. |
| Making a link between this device and a server | **Connect**, **Connect again**, **Disconnect** | "pair", "link", "register" | "Pair" sounds like Bluetooth. |
| What is typed to connect | **Code** | "pairing code", "token" | The admin page says "the code" and "Make a new code". Two names for it would confuse. See section 4. |
| The web page of the server | **Admin page** | "server page", "the server's page", "the server's web page" | One name. It also tells a person who is not the owner that this page is not for them. |
| The person who runs the server | **The server's owner**, then **the owner** | "admin", "administrator" as a person | |
| The folder on the server that holds the vault as plain files | **Server folder** | "disk version", "the server's vault folder", "the storage" | |
| An edit that is not on the server yet | **Change**; it is **sent** | "operation", "queue" | |
| Getting a file onto this device | **Download**; a large file in progress is **Uploading** or **Downloading** | "fetch", "pull", "receive" for a file | "Sent" and "received" are for changes in the Activity list. |
| Comparing every file with the server | **Check of all files**; in progress: **Checking files** | "full check", "reconcile", "scan" | |
| The server waits for its owner before it deletes | **Delete waiting for approval** | "held delete", "hold" | |
| The server stopped sync for a while | **Server paused sync** | "Server paused" | A pause the person makes may come later. The label says who paused. |
| Codes and numbers for a person who helps | **Details for support** | "Details" alone for codes, "debug", "diagnostics" | |
| The rest of what a state says | **What this means** | "About this status", "Details" for sentences | One label for one kind of step. |

## 2. Tone rules

1. **Say what happened, then what is kept, then what to do.** Every state has these three parts
   (`StateText`: `what`, `safe`, `todo`). None is ever empty. When there is nothing to do, say
   "Nothing to do."
2. **Calm.** No "error", "failed", "fatal", "warning", "invalid" as a label. No exclamation mark.
   No capital letters for a whole word.
3. **No blame.** Not "you entered a wrong code". Say "That code does not match."
4. **No technical words:** revision, token, journal, protocol, API, queue, hash, cursor, epoch,
   manifest, payload, sync engine, and no code name such as `path-rejected`. A code is shown only
   under "Details for support".
5. **Say only what the device knows.** "The server no longer accepts this device. It may have been
   removed", not "This device was removed".
6. **Never promise.** Not "yet" for a thing that may never come. If the product does not do a
   thing, say so plainly and say what works instead.
7. **Short, plain words.** "use", not "utilise". "accept", not "take" in the sense of accept.
   "Can't", not "unable to". One idea in one sentence.
8. **Whole sentences.** A sentence is never built from pieces. A name or a number goes into a place
   in the sentence. Every count has one sentence for one and one for many (`plural`).
9. **Buttons are verbs** and say what happens: "Download again", "Keep both". A button that
   removes something says what it removes: "Delete the conflict copy".
10. **Names of files are in double quotes**, as they are in the vault.

## 3. Numbers, dates and sizes

- Counts: `plural(n, one, many)`. "1 item", "2 items". Never "item(s)".
- Sizes: decimal units, as phones and macOS show them ("52 MB").
- Dates and times: `Clock.locale` (a BCP 47 tag such as `de` or `en-US`) gives the person's own
  order of day and month and their 12 or 24 hour clock. With no locale the date is written so that
  it can't be misread: "5 Mar 2026, 14:02".
- "Today", "Yesterday" and "3 minutes ago" are English, like every other sentence, until the texts
  are translated.

## 4. Decisions that differ from the review (`TASK-001-REPLY.md`)

See `decisions.md`.
