# Path rules

**Package**: `@obsidockd/sync-rules` (MIT) · **Rules version**: 1 · **Unicode**: 17.0.0 · **Written**: 2026-12-02

These are the real rules for file names and paths. They replace the stand-in (Unicode NFC plus lower case). They own row 1 of Table H in `specs/001-sync-protocol` (`PathPolicy`) and the name part of row 2 (`ConflictCopyPathPolicy`).

The keys made by these rules are stored on servers and devices. A key must never change by accident, so every rule below is held in place by golden vectors (`packages/sync-rules/vectors/path-rules.json`).

## The four promises

1. No file is lost or silently overwritten because of its name.
2. No file is renamed without the person seeing it.
3. A stored key never changes by accident.
4. A device and a server always agree on which paths are one file.

## Words

- **Path**: the name of a file inside the vault, as the person spelled it, with `/` between folders. A path is never changed by these rules.
- **Key**: a second form of the path, made by the rules, used only to decide whether two paths are the same file. Nobody sees a key.
- **Vault**: all devices and the server together.

---

## Part 1. Which paths are one file (the key)

The key is made name by name, in five steps. Two paths are the same file exactly when their keys are equal.

The aim: two paths get one key whenever some supported disk, or Obsidian itself, would take them for one file. Then two notes that could overwrite each other on some device can never both exist in the vault. The second one is refused when it is made (`path-collision`, spec 001 FR-031), the person is told, and nothing is overwritten.

### Rule 1. Accents: both spellings of a letter are one

A letter with an accent can be stored as one character or as a letter plus a mark. macOS gives names in the second form (NFD). Windows, Linux and Android give the first (NFC). The key takes every letter apart, puts the marks in Unicode's fixed order, and puts them together again (NFC).

- **Reason**: a note made on a Mac and the same note made on Windows must be one note.
- **Example**: `Ärger.md` typed on Windows is `U+00C4 r g e r`. The same name from a Mac is `A U+0308 r g e r`. Both have the key `ärger.md`.
- **Example (Korean)**: `한글.md` from a Mac arrives as six separate parts (`ᄒ ᅡ ᆫ ᄀ ᅳ ᆯ`). The key is the same as for the two syllables.
- **Example (Vietnamese)**: `Việt` has two marks on one letter. Whatever order they arrive in, the key is `việt`.
- **Not joined**: letters that only look alike. `ｆ` (full-width) and `f`, `ﾊﾟ` (half-width) and `パ`, `①` and `1` are different names. No disk treats them as one, and a person who typed them meant them.

### Rule 2. Case: capitals and small letters are one, in every script

Windows, macOS (by default) and Android storage do not tell `Plan.md` from `plan.md`. Linux and iOS do. The key uses Unicode **full case folding**, which is the complete form of "compare without case".

- **Reason**: lower-casing is not enough. German `ß` has the capital form `SS`, so a disk that ignores case can take `Straße.md` and `STRASSE.md` for one file. Greek has two small forms of sigma (`σ` and, at the end of a word, `ς`) for the one capital `Σ`.
- **Example**: `Straße.md`, `STRASSE.md`, `strasse.md` and `Straẞe.md` all have the key `strasse.md`.
- **Example**: `ΟΔΟΣ.md` and `οδος.md` both have the key `οδοσ.md`.
- **Example**: `ﬁle.md`, written with the single character `ﬁ`, has the key `file.md`.
- **Cost, accepted**: `Maße.md` (measures) and `Masse.md` (mass) cannot both be in one folder. The second is refused when it is made, with a message. This is the price of never overwriting one with the other on a phone.
- **Checked**: for every one of the 1,112,064 Unicode code points, the key of its capital and the key of its small letter (as the JavaScript engine makes them) equal its own key.

### Rule 3. What nobody sees is not part of the key

Some characters show nothing: the zero-width space, the byte order mark, the soft hyphen, direction marks, the joiner inside an emoji, the "show as emoji" selector. Unicode lists them (property `Default_Ignorable_Code_Point`). The key leaves them out.

- **Reason 1**: two notes whose names look exactly the same should not be two notes. `plan.md` and `plan.md` with a zero-width space pasted in from a web page look identical in every file list.
- **Reason 2**: Android storage with case folding (ext4 and f2fs "casefold") has treated such names as one file. Whether a kernel does so has changed between kernel versions, so the only safe choice is to treat them as one.
- **Example**: `❤️.md` (heart plus selector) and `❤.md` have the key `❤.md`.
- **Example (Nepali)**: `पर्‍यटन.md` uses a zero-width joiner to shape the letter. Its key is the same as without the joiner. The name itself keeps the joiner: only the key ignores it.
- **Example (Persian)**: `می‌خواهم.md` uses a zero-width non-joiner. Same rule: the name is kept exactly, the key ignores the mark.
- **Not left out**: spaces of any kind (no-break space, the Japanese wide space), dashes, quotes. They are visible, so they are part of the name.

### Rule 4. The four letters I, i, İ and ı are one

Turkish and Azerbaijani have four letters where English has two: `I`/`ı` (without dot) and `İ`/`i` (with dot). The key treats all four as `i`.

- **Reason**: every system pairs them differently. English pairs `I` with `i`. Turkish pairs `I` with `ı` and `İ` with `i`. JavaScript's upper-casing turns `ı` into `I`. The old Mac file system turns `İ` into `i`. Treating all four as one is the only rule that is right for both languages and safe on every disk.
- **Example**: `İstanbul.md`, `istanbul.md`, `ISTANBUL.md` and `ıstanbul.md` all have the key `istanbul.md`.
- **Example**: `Diyarbakır.md` and `DİYARBAKIR.md` have the key `diyarbakir.md`.
- **Detail**: `İ` is `I` plus a dot above. The key removes that dot from an `i`, unless another accent stands between (the same condition Unicode's own casing rules use).

### What the key guarantees

- **The key of a key is the same key.** Checked for every code point and for 20,000 random names.
- **Name by name.** The key of `a/b` is the key of `a`, a slash, the key of `b`.
- **Every text has a key**, a refused path too, and it is the same on every engine.
- **ASCII is unchanged from the stand-in**: `Notes/A.md` has the key `notes/a.md`, as before.

---

## Part 2. Which paths a vault takes at all

### Rule 5. Paths no vault takes

A path that breaks one of these is refused by the server and by every device, with the same word. The file stays where it is, untouched, and the person is told which name and why (`pathProblem` gives a sentence).

| Word | Refused | Reason | Example |
|---|---|---|---|
| `empty-path` | The empty path | Nothing to name | |
| `path-too-long` | More than 1,024 characters (UTF-16 units) | At most 3,072 bytes, which leaves room for the vault's own folder on every platform | |
| `control-character` | Tab, line break, and the other characters below U+0020, and U+007F | Windows and Android cannot store them, and they break logs and lists | `Icon` followed by a carriage return (an old Mac file) |
| `not-unicode` | Half of a surrogate pair | It is not a character. It cannot be written as UTF-8, so it would arrive as a different name: a silent rename | `\uD800.md` |
| `escapes-vault` | A backslash, a name that is empty, `.` or `..`, a leading or trailing slash, one letter and a colon at the start | Each can lead out of the vault folder on some platform (constitution VIII) | `../a.md`, `C:/x.md`, `a\b.md` |
| `invisible-name` | A name with nothing visible in it, or nothing visible but one or two dots | It cannot be told from no name, or from `..` | a name that is only a zero-width space |
| `name-too-long` | A name of more than 255 bytes in UTF-8 | The limit of Linux, macOS, Android and iOS. It is 255 Latin letters, 127 letters like `ä`, 85 Japanese or Nepali characters, 63 emoji | 86 times `語` |

- **New compared with the stand-in**: `not-unicode` and `invisible-name`. Everything else was already refused.
- **Deliberately taken**: every name that at least one platform can hold. `Re: plan.md`, `what?.md`, `CON.md` and `note.` are fine on Linux, so the vault takes them. See Part 3.

---

## Part 3. Names one platform cannot hold

### Rule 6. What each platform cannot hold

| | Windows | macOS | Linux | Android | iPhone, iPad |
|---|---|---|---|---|---|
| Characters `< > " \| ? *` | no | yes | yes | no | yes |
| Colon `:` | no | no | yes | no | no |
| Name ends in a dot or a space | no | yes | yes | no | yes |
| Device names (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`, `LPT0`-`LPT9`, `COM¹`-`COM³`, `LPT¹`-`LPT³`, `CONIN$`, `CONOUT$`, `CLOCK$`), with any ending | no | yes | yes | yes | yes |
| Disk ignores case | yes | yes (default) | no | yes | no |

- **Windows device names**: Windows looks only at the part before the first dot, ignores spaces at its end, and ignores case. So `NUL.md`, `aux.tar.gz` and `con .txt` are all the device.
- **Probed on Windows 11 (NTFS), 2026-12-02**: a program like Obsidian *can* create `CON` or `note.` there, and Explorer then cannot open or delete it. `a:b.txt` creates a file called `a` with the content hidden in a side stream. So "try and see" is not an option: the device must refuse first.
- **Colon on Apple platforms**: the disk can store it, but Finder shows it as `/` and Obsidian refuses to create it. We treat it as "cannot hold". Not checked on a real Mac.
- **Android**: shared storage takes names by FAT rules whatever is below it.

### Rule 7. What a device does with a name it cannot hold

1. It does **not** write the file, and it does **not** rename it or drop it.
2. The file stays on the server and syncs normally between all devices that can hold it.
3. The device records it as "on the server, not on this device" (the quarantine of spec 001 SP-052) and its sync position moves on. It sends no delete.
4. The person sees it: which file, on which platform, and why, in one sentence. Example: *"notes/Re: plan.md" cannot exist on Windows, because the name "Re: plan.md" contains ":".*
5. The person can rename it from that message. A name that works everywhere is offered (`Re- plan.md`). The rename is an ordinary rename, so every device sees it. Nothing is renamed without that choice.
6. A device can ask the same question for all platforms when a note is *made*, and warn at once: "this name cannot exist on Windows and Android".

- **Reason**: the best products do not rename silently (the person loses track of the file) and do not fail silently (the file is missing without a word). Dropbox marks such files and leaves them in the cloud. Syncthing shows an error on the device. Nextcloud, since version 30, refuses such names for the whole server, which punishes Linux users for a Windows limit. We keep the file everywhere it can live, and say so where it cannot.
- **Function**: `platformProblem(path, platform, options)` returns null or `{ platform, reason, name, character, because }`. `platformProblems(path)` asks for all five. `nameForEveryPlatform(name)` makes the offered name.

### Rule 8. Things that are told, never changed

`nameNotes(name)` reports things a person may not have meant. None of them stops a sync.

| Note | What | Example |
|---|---|---|
| `invisible-character` | A character that shows nothing, where it does no work | a zero-width space pasted from a web page |
| `direction-mark` | A mark that turns the reading direction. It can show `evil[mark]gnp.md` as `evilpng.md` | U+202E |
| `unusual-space` | A no-break space or other rare space | `a b.md` with U+00A0 |
| `leading-space` | A space at the start | ` plan.md` |
| `breaks-links` | `# ^ [ ] \|`, which break an Obsidian link to the note | `a #1.md` |
| `accents-apart` | The name is in the Mac spelling (NFD) | |

- The joiners inside an emoji, in Nepali, Hindi, Persian and Arabic text, and the Japanese wide space are **not** reported: there they are correct.
- **Look-alike letters** (Latin `a` and Cyrillic `а`) are neither joined nor reported. Both are ordinary letters of real languages, and a rule that flags them would flag every Russian file name.

### Rule 9. Length limits

A length means different things on different platforms, so each is counted the way the platform counts.

| Platform | Longest name | Longest full path (with the vault's own folder) |
|---|---|---|
| Windows | 255 UTF-16 units | 259 units, and 247 for a folder. 32,767 when long paths are turned on |
| macOS, iOS | 255 bytes of UTF-8, and 255 units once the accents are taken apart (old HFS+ disks) | 1,023 bytes |
| Linux, Android | 255 bytes of UTF-8 | 4,095 bytes |

- **Example**: a name of 100 Japanese characters is 100 units (fine on Windows) and 300 bytes (too long everywhere else). The vault refuses it (Rule 5), because the server could not store it either.
- **Example**: `notes/` plus a name of 254 letters is fine on a phone and too long under `C:\Users\Ana\Documents\Vault`. Windows quarantines it and says: "it is 289 characters long with the vault's own folder, and the longest path there is 259".
- The caller passes the vault's own folder (`options.root`). Without it a usual length is assumed: 80 characters on Windows, 224 bytes on Apple platforms.

---

## Part 4. What is never synced

### Rule 10. Files that stay on their device

`localOnly(path)` says why a path stays where it is. Such a file is simply not sent. Sync never deletes or renames it.

| Word | What | Reason |
|---|---|---|
| `obsidian-settings` | `.obsidian` (or the folder the person chose instead) | Each device has its own windows, plugins and themes. Syncing them needs its own design and is not part of this feature |
| `obsidian-trash` | `.trash` at the top of the vault | Deleted notes are kept by the server's history instead |
| `hidden` | Any name that starts with a dot | Obsidian does not show them, and other tools keep their state there: `.git`, `.stfolder`, `.DS_Store` |
| `system-file` | `Thumbs.db`, `desktop.ini`, `$RECYCLE.BIN`, `System Volume Information`, and names starting with `~$` | Written by the system or by office programs, different on every machine |

---

## Part 5. Conflict copies

### Rule 11. A name a person understands

When two devices change the same note and the changes cannot be merged, the losing version is kept as a second file. Its name:

```
plan.md   →   plan (conflict from Pixel 8, 2026-12-02 14.05).md
```

The original name, then in round brackets: the word **conflict**, **whose device** the version came from, and **when**.

**What others do, and what their users say** (read 2026-12-02, see Sources):

| Product | Name | Complaint |
|---|---|---|
| ItSyncs before this | `plan-kQ3xVb7TzmE1a9cR4nYw2g.md` | Unreadable |
| Syncthing | `plan.sync-conflict-20261202-140500-ABCDEFG.md` | The device is a code nobody knows. The date is a row of digits |
| Nextcloud | `plan (conflicted copy 2026-12-02 140500).md` | Says nothing about which device |
| Dropbox | `plan (Ana's conflicted copy 2026-12-02).md` | No time: two conflicts on one day get `(1)`, `(2)` |
| Obsidian Sync | `plan (Conflicted copy Pixel 8 202612021405).md` | The date is a row of digits |

**What ours does:**

- **Readable at a glance**: plain words, a dated time a person can read (`2026-12-02 14.05`), the device by the name its owner gave it.
- **Sorts beside the original**: it starts with the original's name. Several copies from one device sort by time.
- **Keeps the ending**, so the file opens in the same program. A doubled ending stays whole: `Drawing.excalidraw.md` becomes `Drawing (conflict from iPad).excalidraw.md`, and is still a drawing. `backup.tar.gz` keeps `.tar.gz`.
- **Safe on every platform**: no colon in the time, nothing from the device's name that a platform or an Obsidian link cannot hold, never a dot or space at the end. A copy of `CON.md` is `CON (conflict …).md`, which Windows can hold.
- **Within the limits**: at most 255 bytes and a path of at most 1,024 characters. When the name would be longer, the *original's name* is cut. The ending, the device and the time stay. The cut never falls between a letter and its accent, inside an emoji, inside a flag, or inside a Korean syllable.
- **Never collides**: the server tries 16 names (spec 001 FR-133). Tries 2 to 6 count: `plan (conflict 2 from Pixel 8, …).md`. From try 7 on, the name also carries the copy's revision, which no other file has, so try 7 is always free in the same folder. Tries 9 to 16 go up one folder each, as FR-133 requires.
- **No clock inside**: the function is handed the time as plain numbers. It reads no clock, so it is the same in the simulator.
- **Degrades cleanly**: no device known gives `plan (conflict, 2026-12-02 14.05).md`. No time gives `plan (conflict from Pixel 8).md`. Neither gives `plan (conflict).md`.

**Three examples**

| Original | Known | Copy |
|---|---|---|
| `Projects/plan.md` | Ana's MacBook, 2 Dec 2026, 14:05 | `Projects/plan (conflict from Ana's MacBook, 2026-12-02 14.05).md` |
| `योजना.md` | राजको फोन, same time | `योजना (conflict from राजको फोन, 2026-12-02 14.05).md` |
| `Drawing.excalidraw.md` | iPad, second copy in the same minute | `Drawing (conflict 2 from iPad, 2026-12-02 14.05).excalidraw.md` |

- **Function**: `conflictCopyName(name, revision, attempt, facts)` and `ConflictCopyPaths.candidate(original, revision, attempt, facts)`.
- **Today the port has no place for the device and the time** (`candidate(original, revision, attempt)`). Until the callers pass them (see Requests), the name is `plan (conflict).md`, `plan (conflict 2).md`, and from try 7 `plan (conflict 7, kQ3x…).md`.
- The word "conflict" is English on every device. Translating a file name would give one file two names.

---

## Part 6. Keeping keys stable

### Rule 12. The rules are pinned to Unicode 17.0.0, with tables in the repository

The key never asks the JavaScript engine about Unicode. The tables for accents, case folding and invisible characters are generated from the official Unicode data into `packages/sync-rules/src/unicode-tables.ts` (48 KB) and are part of the source.

**What was found about the engine's own functions:**

- `String.prototype.normalize` and `toLowerCase` follow the Unicode version the engine was built with. Node 24.22 reports Unicode 17.0. An older phone's WebView reports an older one. A character added in between would get a different key on the phone than on the server.
- `toLowerCase` is not case folding. It leaves `ß` alone, so `Straße` and `STRASSE` got different keys under the stand-in.
- `toLowerCase` depends on the neighbours of a letter. Under the stand-in, `ΟΔΟΣ` had the key `οδος` (final sigma), but `ΟΔΟΣ.md` had the key `οδοσ.md`, because a letter follows the dot. One word, two keys.
- For characters that already exist, Unicode promises that normal forms and case folding never change. So the engine's functions are stable for old characters and unstable only for new ones. Our tables remove that last part.

**What this means:**

- A character that does not exist in Unicode 17 keeps itself as its key, for ever, on every engine.
- Moving to a later Unicode version is a deliberate step: a new rules version, new golden vectors and a conversion (Rule 13). It cannot happen by updating Node.
- `KEY_RULES = { version: 1, unicode: "17.0.0" }` is exported. **A store should record it beside its keys**, so it can tell which rules made them.

**How it is held in place:**

- The generator checks the SHA-256 of each Unicode data file before it reads it.
- The built code passes all 20,034 lines of Unicode's official normalization test, and agrees with the engine's `normalize` on every code point.
- A test hashes the key of every one of the 1,112,064 code points. Any change to any table changes the hash.
- The golden keys were also computed a second, independent way (the engine's `normalize` plus `CaseFolding.txt` read directly) and agree.
- Source and licence: `packages/sync-rules/unicode/SOURCE.md`. The data is under the Unicode License V3, a permissive licence. No npm dependency was added.

### Rule 13. Converting keys stored under the stand-in

**Does the key of an existing file change?** For almost every file, no. It changes only when the path contains one of these:

| What | Stand-in key | New key | How common |
|---|---|---|---|
| An invisible character (4,174 code points): emoji with a joiner or selector, a pasted zero-width space, Nepali/Hindi/Persian joiners | kept it | left out | **Common**: `❤️.md`, `👨‍👩‍👧.md`, `पर्‍यटन.md` |
| `ß` or `ẞ` | `ß` | `ss` | Common in German |
| `İ` (capital I with dot) | `i` + dot above | `i` | Common in Turkish |
| `ı` (dotless i) | `ı` | `i` | Common in Turkish |
| Greek final sigma `ς` | `ς` | `σ` | Common in Greek |
| Greek letters with iota below (63, such as `ᾳ`) | themselves | letter + `ι` | Ancient Greek only |
| Ligatures `ﬀ ﬁ ﬂ ﬃ ﬄ ﬅ ﬆ` and 5 Armenian ones | themselves | the separate letters | Rare (pasted from PDFs) |
| `µ` (micro sign), `ſ`, `ŉ`, `ẚ`, `ẛ`, 7 Greek symbol letters, Armenian `և`, 9 old Cyrillic letters, the mark U+0345 | themselves | the plain letters | Rare |
| Cherokee (172 letters) | small letters | capitals, as Unicode folds them | Rare |

That is 275 code points besides the invisible ones. The complete list, with both keys for each, is in the vectors file under `changedCodePoints`, and a test compares it against all of Unicode. Paths in plain ASCII, accented Latin, Cyrillic, Chinese, Japanese, Korean, Arabic, Hebrew, Thai and Indic scripts without joiners keep their keys.

**What a conversion does** (`planKeyConversion(livePaths)`, pure, given the live paths of one vault oldest first):

1. **`changed`**: for each listed path, store the new key. The mapping for any single path is `keyChange(path)`, which returns `{ before, after, changed }`. The new key of any path, live or deleted, is `pathKey(path)`. **The path itself is never changed.**
2. **`clashes`**: paths that were separate files and now share a key (for example `Straße.md` and `STRASSE.md`). A store cannot hold two live files under one key. The plan keeps the oldest at its path and gives each other one a free path beside it, such as `STRASSE (same name 2).md`. The store must make that an ordinary move in the journal, so every device sees a rename, and must alert the owner. No content is merged or dropped.
3. **`refused`**: paths the stand-in took and these rules refuse (half a surrogate pair, a name with nothing visible). The file stays stored and readable, and the owner is told. No device will take the name until it is changed.
4. Record `KEY_RULES` as the rules of the stored keys.

Devices must convert too: a device's own store holds keys (plugin-store tables, the path index). The same functions apply.

- **Do not recompute old keys to find rows.** The stand-in's keys depended on the engine. Find rows by path or by file ID, and write `pathKey(path)`.

**How it is built** (branch `build/server-path-rules`):

- **Server**: step 3 to 4 of the journal (`packages/server-store/src/key-conversion.ts`), inside the data folder's update: safety copy first, one transaction, a newer folder refused. The journal then holds `KEY_RULES`. A file that must move because of a clash waits in the journal, and the running server makes the move through the engine before it lets any device in. The owner gets `same-name-renamed` with both names, or `name-refused`.
- **The update stops, with nothing changed and both files named, in two rare cases** the plan does not cover: a file whose new name is the folder of another file, and a clash whose new name would be too long. The owner starts the version before, renames one file and updates again. This is the one exception to D12.
- **Device**: schema 4 of the plugin's store (`packages/plugin-store/src/schema.ts`) gives every binding the new key in the one transaction of its upgrade. A device moves no file by itself: the server's move reaches it as a rename.
- **Any order works.** Tested with the real device core: server first, devices first, and one device ahead of the other (`packages/server-app/test/name-rules-orders.test.ts`).
- **The server's own disk** (request R7): a server on Windows keeps a file named `Re: plan.md` or `CON.md` in its content store only, syncs it as any other, and tells the owner once (`name-not-on-server-disk`).

---

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | The key equates more than any single disk does (the union of all of them) | A false "same file" costs a rename with a message. A missed one can overwrite a note |
| D2 | Full case folding, not lower-casing and not simple folding | `ß`/`SS`, `ς`/`Σ`. Android's casefold uses full folding |
| D3 | The key ends in NFC, not NFD | Keeps the stand-in's keys for nearly all existing files. Shorter and readable in a database |
| D4 | Invisible characters are left out of the key and kept in the name | Looks-the-same must be the-same. Emoji and Nepali keep their exact spelling |
| D5 | `I i İ ı` are one | Right in both English and Turkish, and safe on every disk |
| D6 | The vault takes every name some platform can hold. A device that cannot hold it quarantines and says why | Rule 7. A Linux user is not punished for a Windows limit |
| D7 | The vault refuses backslash, control characters and a leading drive letter everywhere, as the stand-in did | They can lead out of the vault folder or break a platform, and the server may itself run on Windows |
| D8 | The vault's name limit is 255 **bytes** | The server stores plain files on Linux. A name it cannot store cannot be kept safe |
| D9 | Tables in the repository, pinned to Unicode 17.0.0 | Rule 12 |
| D10 | Conflict copies carry device and time as words, and the revision only from the 7th try | Readable first, collision-free always |
| D11 | A doubled ending (`.excalidraw.md`, `.tar.gz`) stays whole in a copy's name | The merge rules and other plugins tell a file's kind by it |
| D12 | A key clash found by a conversion is solved by a visible move plus an owner alert, never by stopping the upgrade | An upgrade that stops strands every device |
| D13 | `.obsidian` is not synced by this feature | Needs per-file merge rules. Out of scope here |
| D14 | The golden vectors builder is not in the repository. The JSON file is the truth | A script that regenerates expected values would defeat them |
| D15 | Colon is "cannot hold" on macOS and iOS | Finder shows it as `/`, Obsidian will not create it. Safe side |

## Known limits, said plainly

- **Not tested on real macOS, Linux, Android or iOS disks.** The platform table comes from the platforms' documentation and from one probe on Windows 11 NTFS. The existing table in `plugin-host/src/capabilities.ts` made the same assumptions.
- **One rare case the key does not join**: a Greek letter with iota below followed by a mark of another script, upper-cased by a program that does not normalize first. Unicode's own matching has the same gap. No real name is known to hit it, and the Windows 11 disk probed does not join it either.
- **Look-alike letters across scripts** are not joined and not reported (Rule 8).
- **Very deep encrypted folders** (eCryptfs allows only 143-byte names) are not covered.
- **The colon rule on Apple platforms** and **the trailing dot rule on Android** are conservative, not measured.
- **The conflict copy's words are English only.**

## Sources (read 2026-12-02)

- Unicode Character Database 17.0.0: <https://www.unicode.org/Public/17.0.0/ucd/>
- Unicode License V3: <https://www.unicode.org/license.txt>
- Windows file naming: <https://learn.microsoft.com/windows/win32/fileio/naming-a-file>
- Linux case folding and ignorable code points: <https://lkml.iu.edu/hypermail/linux/kernel/2412.1/05311.html>, <https://lore.kernel.org/linux-fsdevel/20180125025349.31494-14-krisman@collabora.co.uk/T/>
- Obsidian Sync conflict files: <https://obsidian.md/help/sync/troubleshoot>
- Nextcloud conflict files: <https://docs.nextcloud.com/desktop/3.6/conflicts.html>
- Syncthing conflict files as users meet them: <https://forum.obsidian.md/t/issue-with-using-obsidian-and-syncthing-on-multiple-device/41815>
- Dropbox case conflicts: <https://help.dropbox.com/en-en/organize/case-conflict>
- The Dropbox and Syncthing name formats in the table are as commonly reported by users, not read from an official page today.
