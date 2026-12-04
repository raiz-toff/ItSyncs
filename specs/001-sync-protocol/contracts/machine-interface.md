# Contract: Sans-I/O Machines

**Packages**: `@obsidockd/protocol` (shared types), `@obsidockd/device-core` (MIT), `@obsidockd/server-core` (AGPL-3.0-only)

This contract defines how the device and server cores take inputs and return effects. The simulation kernel is the first driver. The real server and plugin drivers in later features must obey the same rules.

## 1. Common shape

```ts
export interface Step<State, Effect> {
  readonly state: State;
  readonly effects: readonly Effect[];
}

export interface Machine<State, Input, Effect, Env> {
  start(config: MachineConfig): State;
  step(state: State, input: Input, env: Env): Step<State, Effect>;
}

export interface DeviceEnv {
  random(bytes: number): Uint8Array;
}
export interface ServerEnv extends DeviceEnv {
  nowMs(): ServerTimeMs;
}
```

The device core has no clock in `env`. Device timers are durations handled by the driver, and file modification times arrive as data the core ignores, so a device clock cannot affect any outcome (FR-008).

## 2. Rules every machine obeys

| Rule | Statement | How it is checked |
|---|---|---|
| **M1 Pure step** | `step` is synchronous and depends only on `state`, `input`, and values drawn from `env` | Token denylist, SP-208, SP-209 |
| **M2 Effects are data** | An effect is a plain serialisable object with an `id` and a `kind` | Kernel digests every effect |
| **M3 One durable effect at a time per lane** | A step that emits a durable effect emits only that effect. The next effect in that lane comes only after its result returns. The write lane is one lane, and each transfer is its own lane | Kernel driver throws on violation |
| **M4 Reads are effects** | Durable state is read through effects, and results return as inputs | Machines hold no store reference |
| **M5 Volatile state only** | Machine state holds only work in progress. Anything needed after a crash goes through a durable effect | Crash matrix |
| **M6 Crash means restart** | After a crash the driver discards the state and in-flight effects, then calls `start` and sends a `start` input | Crash matrix |
| **M7 Total** | Every input is handled in every state. Unexpected inputs are ignored or reported, and never throw | Fault runs |
| **M8 No hooks** | Production code has no test flags or fault switches | Planted faults live in `sim-kernel` |

**Durable effects** are `store-content`, `commit`, `apply-plain-file`, `open-upload`, `put-chunk`, `bind-lineage`, `record-evidence`, `accept-journal`, `adopt-volume`, `run-retention`, `device-commit`, `stage-content` and `vault-apply`.

## 3. Injected pure policies

These are deterministic functions, so they are passed in at construction and do not need effects.

| Policy | Package | Used by |
|---|---|---|
| `PathPolicy`, `ConflictCopyPathPolicy` | `protocol` | Both cores |
| `CryptoPort` (hash, HMAC tag, verify) | `protocol` | Server core. The key stays inside the port |
| `sha256` (pure function, no key) | `protocol` | The `CryptoPort` and `ContentHasher` doubles. The device core never hashes file content inside a step: it uses the `hash-content` effect, so a large attachment cannot block the mobile main thread (FR-136) |
| `VersionRegistry` (supported versions and codecs) | `protocol` | Both cores |
| `DeviceCapabilities` (platform limits, and evaluating selective-sync rules passed in as data) | `protocol` | Device core |

Selective-sync rules can change while the app runs, so they are not part of the policy. The device reads them through the `read-capabilities` effect and holds the result in machine state until the next `selective-sync-changed` input.

When rules the device reads no longer exclude a path, the device releases each `excluded` record there while it is idle, in one `device-commit`, and rescans (owner decision I, 2026-11-22). A record of a server file the device was told about becomes a binding that holds no content, marked `needsCurrent`. The device then fetches that file's current revision by file ID, so files it skipped there that still exist on the server are downloaded. A record of a file the user moved out of the synced set is dropped, and a local file there is recorded as a new file (FR-045). A local file at a released path is never overwritten; it is recorded as the user's own new file, as under rule 2a of section 5.5. During a cold-start reconcile nothing is released; the reconcile records exclusions under the rules it reads, and records left from earlier rules are released once it finishes (data-model `LocalExclusion`).

## 4. Server machine

### 4.1 Inputs

| Input | Meaning |
|---|---|
| `start` | The process started or restarted |
| `request` | Encoded sequenced or transfer request from a connection |
| `effect-result` | The result of an earlier effect |
| `owner-action` | Accept, Restore or Decide later on a hold, confirm restore, adopt a volume, confirm device list, restore a file, restore a vault, undo a vault restore, delete an undo point, use the disk version (for one finding, or every held finding at once). A restore of a file carries `base`, the revision the owner saw as the file's current one when choosing; the core never fills it from current facts, and one that names no `base` is refused with `base-required` (FR-038, 2026-11-23). It is decided through Table E on that base: `base-unknown` (the base is not in the file's lineage) commits nothing, and the action is answered `done` with that outcome, not refused (decision AE of 2026-11-23, kept as built); a deleted file is revived (row 2); content the file already holds is `already-present` (row 3); with no content change after the base, one revision holds the restored content and path (row 4); otherwise (`stale`, row 5) the file keeps its newer content and the restored content is committed as a conflict copy in the same step through the conflict-copy decision, or answered `already-present` when a live copy already holds it. As in section 4.7, a file moved by a path-changing revision after the base keeps its current path. Like every owner action, it commits no operation record. A restore of a vault carries `head`, the vault's head the owner saw when choosing; the core never fills it from current facts, and one that names no `head` is refused with `head-required`. A `head` above the vault's head, or below the restore position, is refused with `unknown-target` and the detail `seen-head` (FR-126, decision V, 2026-11-23; section 4.7) |
| `server-origin-change` | Disk watcher, web UI or API change (FR-038). A web or API edit, move or delete carries `base`, the revision its initiator last read. The core never fills `base` from current facts, and a web or API change with no `base` is refused. A disk-watcher change uses the last revision written to that path. A web or API change commits its operation record as a device operation does, and a disk-watcher change commits none ([data-model.md](../data-model.md#28-operationrecord-d)) |
| `timer` | Periodic device-state evaluation (FR-106), retention maintenance, and a retry of pending plain-file changes, which repeats the owner alert while any remain |

### 4.2 Effects

| Effect | Durable | Interface | Purpose |
|---|---|---|---|
| `load-boot` | No | `ServerStore` | Read server state at startup, including `secretStatus` |
| `startup-check` | No | `RestoreEvidencePort` | Restore evidence and volume check |
| `read-pending` | No | `ServerStore` | List committed plain-file changes not yet applied |
| `disk-check` | No | `ServerStore` | Report differences between the disk and the journal as `DiskFinding` values |
| `consult-disk-guard` | No | `DeleteGuardPort` | Ask whether a batch of disk changes may be committed (FR-132). Idempotent per batch ID |
| `authenticate` | No | `AuthPort` | Identify the device, vault and the epoch its token was issued under |
| `read-request-facts` | No | `ServerStore`, `RetentionPort` | Facts for Table R |
| `read-op-facts` | No | `ServerStore`, `RetentionPort` | Facts for one operation's decision table |
| `read-page`, `read-manifest` | No | `ServerStore` | Pull pages and manifest pages |
| `read-state-at` | No | `ServerStore` | Read a page of a vault's live files as of a journal position |
| `read-device-states` | No | `ServerStore`, `RetentionPort` | Every device record of a vault with its count of journal entries behind, and the retention floor, for device-state evaluation (FR-106) |
| `read-content` | No | `ServerStore` | Serve a byte range of retained content |
| `consult-guard` | No | `DeleteGuardPort` | Table D row 4. Idempotent per operation ID |
| `validate-merge` | No | `MergePolicy` | Table M rows 3 and 4 |
| `open-upload` | **Yes** | `ServerStore` | Create or read an upload session |
| `put-chunk` | **Yes** | `ServerStore` | Verify and flush one chunk before reporting it received |
| `store-content` | **Yes** | `ServerStore` | Step 1 of the write order. Can also retain the bytes of a disk finding, read from its path and verified against its hash |
| `commit` | **Yes** | `ServerStore` | Step 2: one atomic transaction, flushed before its result returns |
| `apply-plain-file` | **Yes** | `ServerStore` | Step 3: one plain-file step, with a result of applied, failed or waiting |
| `bind-lineage` | **Yes** | `AuthPort` | Bind the token to a new lineage before the begin response is sent |
| `record-evidence` | **Yes** | `RestoreEvidencePort` | Record the served state after a journal commit and before any send exposes it |
| `accept-journal` | **Yes** | `RestoreEvidencePort` | Accept the current journal as the evidence baseline after a new epoch commits |
| `adopt-volume` | **Yes** | `RestoreEvidencePort` | Record that the owner adopted this volume, before step 2 runs again. Repeating it is harmless |
| `run-retention` | **Yes** | `RetentionPort` | Advance the floor and compact, as lane work |
| `send` | No | Driver | Step 4: send a response or hint |
| `alert` | No | `AlertSink` | Tell the owner |
| `schedule-timer` | No | Driver | Request a later `timer` input |

`commit` returns `committed`, `precondition-failed` or `content-gone`.

### 4.3 Startup order

1. `load-boot`.
2. `startup-check`. If the journal is behind the evidence, `commit` a new epoch, suspend tokens and set `evidenceAcceptPending`, then `accept-journal`, then `commit` that flag cleared (FR-082, FR-083). If `load-boot` reports the flag still set, the machine runs `accept-journal` and clears it before `startup-check`, so a crash in this step cannot assign a second epoch.
   - **2a.** `load-boot` reports `secretStatus`. The status is `replaced` when the secret's generation differs from `ServerMeta.secretGeneration`, so a crash after generating a replacement is still noticed. If the secret was replaced, `commit` a new epoch with cause `secret-lost`, set `secretReplaced` and increase `secretGeneration`, in one transaction, before any response is sent. If step 2 also needs a new epoch, one transaction does both.
3. `read-pending`, then one `apply-plain-file` per pending step in order, so plain files match the journal before sync resumes (SP-012, SP-016, SP-019, SP-022). A step that returns `failed` stays pending and alerts the owner, and the `timer` retries it. Until that vault's committed changes are finished, the vault answers sync requests with `sync-unavailable` naming `plain-file-pending`, and other vaults continue (FR-135). A step that returns `failed` with cause `disk-changed` does not keep the vault closed, because step 5 decides that file. A step that returns `waiting` follows the earlier step it waits for.
4. `commit` each vault's `nextSeq` advanced by a fresh gap (FR-115).
5. `disk-check` for every vault. The findings that would create revisions are offered to the guard as one batch through `consult-disk-guard`, whose batch ID is the SHA-256 of the sorted finding IDs, and each finding is then handled by its category (FR-132):

 | Category | Guard answers apply | Guard answers hold |
|---|---|---|
 | `genuine-edit`, `new-file` | Enters the FR-038 pipeline and is committed before the next step | `store-content` retains the bytes, then one `commit` records each finding as `held` with its `baseRevision`, and no revision. The owner is alerted and startup continues |
 | `restored-old-copy` | In this order (FR-140): `store-content` retains any content the server no longer holds, one `commit` records the finding as `flagged`, adds the found hash to `preservedDiskHashes` on every unapplied change for the path, and adds a change that writes the journal's state (or removes the file, when the journal has no file of it at that path: it was deleted or moved from there) and carries the found hash only when the path has none, then `apply-plain-file` puts the file back. A finding equal to an open `restored-old-copy` record adds no second record and still gets this commit and put-back. No revision is created | The same |
 | `missing`, `unreadable`, `emptied`, `symlink`, `canonical-collision` | Recorded as `flagged`, with no revision and no delete | The same |

   The same `commit` sets an open record to `resolved` when the disk matches the journal again, except a `restored-old-copy` record, which stays `flagged` until the owner acts. A difference that returns later gets a new record with the next `occurrence`. While a finding is `held`, the vault keeps serving its journal state, and a plain-file step for that path returns `failed` with cause `disk-changed`, so the disk content is not overwritten, unless the path is absent under FR-141 or the disk holds one of the step's `preservedDiskHashes`. A disk-watcher change while running consults the same guard as a batch of one.

   **Use the disk version (FR-139).** The owner's action enters the recorded content into the FR-038 pipeline on the recorded `baseRevision`, one finding per lane input, and sets the record to `applied` in the same `commit`, so divergence becomes a conflict copy. It is refused with a typed result and the reason for a `missing`, `unreadable`, `symlink` or `canonical-collision` finding, and for content no longer available, which also sets `unavailableReason`.
6. Accept requests. An unfinished restore or undo job resumes in the lane (section 4.7).

**Starting under a hold.** If `load-boot` or `startup-check` reports a sync hold, the machine enters `held` and performs no plain-file write. The exception is a durable `wrong-volume` hold that `startup-check` no longer reports, because the adoption was recorded before a crash: one `commit` clears it before steps 3 to 5 run. Every transition from `held` to `serving` first runs steps 2 to 5, in order, and accepts requests only after they finish, so the evidence comparison is never skipped (FR-131). Adopting a volume first runs the durable `adopt-volume` effect, so step 2 no longer reports the wrong volume. Step 2 can then report `journal-behind`, which assigns a new epoch and suspends tokens before any request is accepted. Confirming a restore commits the new epoch with `evidenceAcceptPending` set, then runs `accept-journal` and clears the flag, so step 2 reports `ok` and a crash between them assigns no second epoch. Ending a `sequence-exhausted` hold belongs to `server-storage-and-retention`, and that exit also runs steps 2 to 5. A crash during these steps repeats them at the next start. While `held`, the machine answers sync requests with `sync-unavailable` (SP-164). The lane accepts only confirm restore, adopt a volume and confirm device list. Every other `owner-action`, and every web or API change, is refused with a typed result and changes nothing. A disk-watcher change is dropped, and startup step 5 finds it again. A `timer` input runs only device-state evaluation, with no retention or plain-file work.

### 4.4 Request pipeline

**One write lane (FR-124).** Every input that reads facts and may then commit runs in one first-in, first-out lane for the whole server: sequenced requests, `owner-action`, `server-origin-change`, `timer` work, and a transfer rejection that must record a hold or alert. The machine starts the next lane input only after the current one has finished its last effect. Inputs that arrive meanwhile wait in machine state and are lost on a crash, so their sources must resend them: devices retry, the owner's action is repeated, and step 5 of startup finds disk changes again. Chunk transfers may run beside the lane because they decide nothing.

**Commit preconditions (FR-124).** Every `CommitTransaction` carries `expect`: for each file it changes, the `latestRevision` the decision read (or `absent` for a new file), and the vault's `head`. `ServerStore.commit` checks these inside the transaction. If any differs, it commits nothing and returns `precondition-failed`, and the machine reads the facts again and decides again. After 3 consecutive failures, an operation receives `retry-later` and an owner action raises an alert. The lane should make this unreachable, so the check is a second line of defence.

```text
receive --> authenticate --> read-request-facts --> evaluate Table R
  rejected: optional commit (hold or alert record), record contact, send rejection
  accepted: commit acceptance, then handle by kind
```

**Authentication always runs first.** Check 1 is still reported first, but the token result decides whether a rejection may be recorded for that device (FR-015, SP-280). Check 3 fails when `devicesSuspendedSince` is set and the token's `issuedUnderEpoch` differs from the current epoch.

**Table R evaluation** is one pure function, `evaluateChecks(facts, request)`, implementing the table's order and skip rules exactly:

| Request or value | Skips |
|---|---|
| Cold-start requests | 4b, 5, 8, 10 |
| Cold-start begin | Also 7. Also 6 when it names no lineage or an authentic lineage with no record |
| Repeat of a known cold-start ID | Answered from its record after 4a, without 6 and 7 |
| Epoch on record as earlier | 4b |
| Cursor or seen position below the retention floor | That position's history comparison at 4b (FR-079). A cursor below the floor continues to check 8 |
| Transfer requests | Checks 7 onward do not apply (FR-095). With a valid cold-start ID, 4b and 5 are skipped |

A cold-start ID is valid only if its record names this device and the request's lineage, and that lineage is the device's current lineage.

After a secret replacement, a value that fails 4a is answered with `epoch-mismatch`, except for the two cold-start cases in the note to Table R.

**Open reconcile.** Cold-start begin sets `reconcileOpen` on the device record, and the first accepted `pull` clears it in the acceptance transaction. A `push` or `confirm-held` while it is set fails check 12 (FR-120, FR-138).

**Confirming held content (FR-138).** A `confirm-held` request passes Table R like any sequenced request, so it is answered only in the current epoch. For each named hash, one `commit` records a retention pin under the rules of FR-069. `ServerStore` rule 13 confirms inside that transaction that the vault holds the bytes, so a `content-gone` result is answered as not held. The response is sent only after that commit.

**Issuing a lineage.** `commit` the lineage records, then `bind-lineage`, then `send`. A repeated begin repeats `bind-lineage`, which is harmless.

### 4.5 Operation pipeline

Operations in a push are decided independently, in listed order (FR-021).

```text
for each operation:
  read-op-facts
  if an operation record exists: return the original result, or operation-id-reused if the fields differ
  decide with the table for its kind
  if the decision must store content the vault lacks: content-missing (record nothing)
  if the quota is reached: retry-later (record nothing, alert the owner)
  store-content (only when new content must be stored)
  commit (entry, revisions, operation record, pending plain change, expect)
    precondition-failed: decide again
    content-gone: report content-missing and record nothing
  record-evidence
  send a hint to every live-update connection in the vault (FR-122)
  apply-plain-file (a failure is alerted and stays pending, and never withholds the result)
send the response after every operation has been decided
```

Every commit that adds a journal entry records evidence and sends a hint, whichever lane input caused it.

A merge is decided in two parts. Rows 1 to 3 of Table M come first, then the check that the server holds the merged bytes, then the validation in row 4, because validation needs those bytes.

**Conflict-copy paths (FR-133).** When a decision needs a conflict-copy path, one `read-op-facts` reads all 16 candidates from `ConflictCopyPathPolicy` at once, and the first free candidate is used. The search therefore ends after one read and cannot stall the lane. If none is free, a device operation receives `retry-later` with reason `copy-path-exhausted`, the owner is alerted, and nothing is committed or dropped. A disk finding stays `held`, a web or API change is refused with a typed result, and a restore or undo job keeps the file as it stands and lists it.

**Decision tables** are pure functions in `server-core`, one per table: `decideEdit` (E), `decideMerge` (M), `decideCreate` (C), `decideMove` (V), `decideFolderMove` (B), `decideDelete` (D) and `decideOffer` (K). Each takes a facts object and returns a decision. Tests assert rows in order, because the first matching row wins.

**Order of revisions.** A revision follows another only by `fileOrdinal`, never by sequence. See [data-model.md](../data-model.md#25-revision-d).

**Owner actions** run in the lane. Accept reads the facts again and applies rows 1 to 3 of Table D at that moment (FR-037). An action on a hold that is no longer `pending` changes nothing, so repeating one after a crash is safe.

**The device of an entry.** The commit of a pushed operation, of a cold-start offer and of an accepted held delete writes the device into the stored entry ([data-model.md](../data-model.md#26-journalentry-d), `device`). The field is for the owner's timeline. It is never part of an entry a page or a manifest serves, of the entry digest or of the history check, and no decision, precondition or retry reads it.

### 4.6 Plain-file steps

Members of one journal entry are applied as a group, one `apply-plain-file` per step. A source that equals, or is an ancestor or descendant of, another member's target or the member's own target first moves to a temporary name outside the vault tree, derived from the sequence and member index. A change is not applied while an earlier pending change touching either of its paths is unapplied. That step returns `waiting`, the result is still sent, and the `timer` retries it. No plain-file step runs while the machine is `held`.

**A missing file put back by the owner (FR-141).** A restore of one file that would change nothing in the journal (the chosen content and path are the newest version's) takes the open findings from the read that loads the file, and only when one is of that file and `missing` at its current path reads the plain-file changes at the paths they name. With an open `missing` finding of that file at its current path, one `commit` with no entry adds a `write` change of the newest content at that path, with `expect` naming the file's latest revision and the head, and `seq` and `ordinal` as for a restored old copy; when the path already has an unapplied change, nothing is committed and that change is tried. Then `apply-plain-file` runs. The answer is `already-present` with the newest revision, whatever the step returns: a failed step alerts the owner and is retried (FR-027). The finding ends with the step. A path that is occupied by then is left as it is (FR-137), and the disk check decides what stands there. Other open findings at the path, a pending delete hold of the file and the epoch are untouched, and under a sync hold the action is refused with `server-held` like every other.

A commit that preserves displaced disk content, as a revision, a conflict copy or a retained restored old copy, or that decides `already-present` naming an existing copy, adds that hash to `preservedDiskHashes` on every unapplied change for that path. A step may overwrite a file changed since the last applied revision only when the disk holds exactly one of those hashes. When the path is absent and has an open `missing` finding, the step writes or removes the file and ends that finding in the same atomic step (FR-141). Otherwise it returns `failed` with cause `disk-changed` and leaves the file untouched (FR-137). Bytes a step displaces are moved aside and checked before they are released (FR-142).

### 4.7 Whole-vault restore and undo

A restore or undo is a durable job. Only one job runs per vault, and a second request is refused. While `held`, no job starts and a running job pauses.

1. **Start.** One `commit` writes the job and, for a restore, the undo point at the current head, with its retention protection (FR-127). The undo point records `seenHead`, the head the restore action carried (FR-126).
2. **Each file.** The job runs one file per lane input, so other lane inputs may run between files. One `commit` holds the file's revisions, if any, its entry in `listed`, and the new `nextFile`. Each file uses an operation ID derived from the job ID and file ID, so a repeat after a crash returns the original result.
3. **Finish.** A `commit` marks the job finished. The list is already durable.

The first matching row wins.

| Job | State of the file | Result |
|---|---|---|
| Restore | Not live at the restore position | Stays live and is listed |
| Restore | Live, with content and path equal to the restore position | No revision |
| Restore | The restore-position content is no longer held | The file is listed with the reason `content-not-held`. A live file keeps its current content, and its path is restored if it can be, by a revision that changes only the path. A deleted file stays deleted and gets no revision |
| Restore | Otherwise | One revision with the restore-position content and path, with content decided by Table E using the file's revision at the head the owner saw (`seenHead`) as base, through the same decision a restore of one file uses (section 4.1; FR-126, decision V, 2026-11-23). `stale` follows FR-038, so the current edit stays and the restored content becomes a conflict copy in the same `commit`, through the conflict-copy decision; a live copy of the file that already holds the restored content is enough, and nothing is added. A file deleted since that head is revived (row 2). A file that was not live at that head was deleted after the restore position, so its restore-position revision stands as the base: if it is live again, its content changed after the owner looked. The undo point is still the head when the job starts, so it holds every change committed between the owner's choice and the restore |
| Undo | Not live at the undo point | Stays live and is listed |
| Undo | No revision of this file carries the operation ID derived from the restore job and this file | No revision. The restore did not change this file |
| Undo | The file is deleted | New revision with the undo-point content and path |
| Undo | Content and path equal the undo point | No revision |
| Undo | Content equals the undo-point or restore-position content | New revision with the undo-point content and path |
| Undo | Any other content | One `commit` creates a conflict copy of the current content and the new revision |

A deleted file that cannot return to its earlier path comes back at its last path, or at a conflict-copy path (FR-133) when another live file holds that one too; either way it is listed (seed 2053). If a file's earlier path is held by another live file, conflicts with a live file's path as an ancestor or descendant, or has been changed by a path-changing revision after the base, the file keeps its current path and is listed. For a restore, the base is the file's revision at the head the owner saw, so a revision is after it exactly when its sequence is above that head. A restore visits the files live at the restore position, at the undo point or at that head. For an undo, the base is the revision the restore job wrote for that file. A revision that would then change nothing is not written. A `commit` that returns `content-gone` during a job is handled like the `content-not-held` row: the file keeps its content, is listed with that reason, and the job moves on to `nextFile`, so it can never retry the same file forever. An undo is refused if the undo point's position record no longer matches the current history. Deleting an undo point is one `commit` that ends its protection and adds no journal entry. A request to delete an undo point named by an unfinished job is refused with a typed result and changes nothing.

## 5. Device machine

### 5.1 Inputs

| Input | Meaning |
|---|---|
| `start` | The app started or restarted |
| `effect-result` | The result of an earlier effect |
| `response` | A decoded server response |
| `connection-lost` | The transport failed before a response arrived |
| `capabilities` | The server's answer to a capabilities request (FR-094). Taken only while the device is asking, and acted on once the lane is idle. Any other is ignored |
| `hint` | A change hint. It only marks a pull as due, and the device pulls as soon as no other sequenced request is outstanding (FR-103, FR-122) |
| `vault-event` | A real vault event: create, modify, rename or delete. Carries an ignored modification time |
| `scan-result` | A scan's findings. It can never create a delete (FR-045) |
| `app-state` | Returned to the app, background, suspended by the operating system, resumed, network regained. Returning to the app makes a check due immediately (FR-123) |
| `selective-sync-changed` | The rules changed. This never creates a delete or move (SP-039) |
| `user-choice` | A held-item or missing-item choice through `delete-safety`. Section 5.7 lists the values and their effects |
| `timer` | Periodic pull, retry, or reply. A `reply` timer carries the ID of the `send`, `transfer` or `send-capabilities` that started it. One for a request, transfer or capabilities request no longer waiting, or started by an earlier effect, changes nothing (FR-145) |

### 5.2 Effects

| Effect | Durable | Interface | Purpose |
|---|---|---|---|
| `load-durable` | No | `DeviceStore` | Read local sync state and check the store stamps |
| `read-capabilities` | No | `DeviceCapabilitiesSource` | Read the current selective-sync rules |
| `device-commit` | **Yes** | `DeviceStore` | One atomic local step |
| `stage-content` | **Yes** | `DeviceStore` | Durably store exact bytes under the hash the core computed through `hash-content`. Returns nothing |
| `hash-content` | No | `ContentHasher` | Return the SHA-256 of the bytes the effect carries, outside the machine's step (FR-136) |
| `vault-read`, `vault-hash`, `vault-list` | No | `LocalVault` | Read local content, its hash, or the list of local files. A hash from `vault-hash` is used only to compare a file with a recorded hash, and never as the key of staged bytes |
| `read-staged` | No | `DeviceStore` | Read frozen bytes by hash, with an optional byte range for one upload chunk or a merge input |
| `vault-apply` | **Yes** | `LocalVault` | Apply one recorded intent idempotently |
| `send` | No | Driver | Send one sequenced request. Carries `replyTimeoutMs`, set by the machine: as the request leaves, the driver starts the `reply` timer for that long, replacing any still running, and its `timer` input names this effect's ID (FR-145) |
| `transfer` | No | Driver | Upload or download chunks. Carries `replyTimeoutMs` for this chunk, which the driver obeys as for `send` (FR-145) |
| `send-capabilities` | No | Driver | Ask the server for its capabilities (FR-094) on a connection of its own, with no token and no counter. The answer arrives as a `capabilities` input, a transport failure as `connection-lost`. Carries `replyTimeoutMs`, which the driver obeys as for `send` (FR-145) |
| `merge`, `validate` | No | `MergePolicy` | Device-side merge and validation |
| `request-held-choice` | No | `HeldItemChoices` | Ask the user about a held or missing item, or all held items at once |
| `report-status` | No | `StatusSink` | Synced, syncing, offline or error, with what to do |
| `notify-user` | No | `StatusSink` | A plain-language message code |
| `schedule-timer` | No | Driver | Periodic pull. The timer restarts when a pull is sent, never when its response arrives, stops counting while the operating system has suspended Obsidian, and fires after 270,000 ms of active time, whether or not the live-update connection is up (FR-057, FR-123). Retry: the wait before a deferred or failed step is tried again, 30,000 ms, doubled after each consecutive reply-timer expiry up to 300,000 ms (FR-145). A `reply` timer is never scheduled through this effect: `send` and `transfer` start it. A timer asked for again replaces the one still running for that purpose |

### 5.3 What the device does next

**Recording a change.** Before recording an operation that carries content, the device reads the bytes with `vault-read`, hashes exactly those bytes with `hash-content`, calls `stage-content` with that hash and those bytes, waits for the result, and only then commits the queue item. The step that emits `vault-read` also captures the operation's `base` and `derivedFromHash`, so a pull applied later cannot change them. Only one recording runs per file. Events for a file with a recording in progress go into an ordered in-memory list. After the queue item commits, or the recording ends with no change because the read returned nothing, the device processes them in order: a save reads the file again, and a delete or rename is recorded under its own rule, so changes to one file are queued in the order they were made. The list does not survive a crash. The startup scan then rediscovers the file's state, and a file absent at that point follows FR-045 and FR-119, so no delete is inferred (FR-136).

**Recording a delete.** A delete event creates a delete only when `vault-hash` shows the file absent, the path has a live binding or a queued create whose file, after its queued moves, is at that path, and no open intent vacates that path. An intent vacates a path while a `remove`, `remove-held` or `move` intent for that path is open, while a `write` intent whose `toPath` differs from its `path` is moving the file from that path, and while any source or temporary step of a `group-move`, including a `waiting` group or a group resumed after a crash, has moved or is moving a file away from that path. Moving a member back from a temporary path ends that step, and its create event at the source is suppressed only when the file holds the member's expected hash. A delete event with a file present at the path creates nothing (FR-045, FR-130). A delete event at a path the device's selective-sync rules exclude creates no delete either (FR-045, 2026-11-23): a bound file the device held there leaves the synced set on this device with an `excluded` record naming the revision held (data-model, LocalExclusion), unless an operation of it is queued, and a queued create that holds the path is recorded absent (data-model 3.3 `foundAbsent`) and is still sent. A delete event at the path of a queued create recorded absent creates nothing (owner decision of 2026-11-22). For a queued create, the delete's target refers to that create, as SP-037 does for an edit and a rename, and the create is still sent. The create's final outcome then decides the delete (FR-143):

| Create's outcome | The queued delete |
|---|---|
| `committed` | Targets `file` at `revision` |
| `conflict-copy` | Targets `copy.file` at `copy.revision`. `file` is the original the copy was made from, and it is never touched |
| `already-present` | Is cleared, because the named file came from another create. The device takes that file on its next pull |
| `path-rejected`, `path-collision`, `not-representable` | Is cleared, together with the create's queue item, blocked item and staged content |
| `content-missing`, `retry-later` | Stays queued, because a deferred outcome decides nothing |

**Deciding a delete during a move (FR-144).** A delete event at a path that an open intent vacates, or has moved a file onto, is kept in memory until no step touching that path is in flight. The device then reads the intent's durable record of which file should now be at that path, and checks it with `vault-hash`. If no file should be there, or the file is present, the event is the device's own echo and is dropped. If the file is absent, the event is a real user delete: the file leaves the intent, its pending values are dropped, and a delete is queued with `pending.base` for a member that has landed, and otherwise with the binding's `base`. If the file is absent and no delete event was kept, as after a crash, the file leaves the intent and the device records a missing item, with no delete inferred. Members that depended on the path are then retried.

**Verifying received content.** The core hashes every downloaded file and every chunk with `hash-content` and compares the result with the expected hash before any staging commit. A mismatch stages nothing and counts as a failed attempt (FR-053). Upload chunks are read from the frozen bytes with `read-staged`, never from the vault, and their hashes come from `hash-content` over those bytes.

When idle, the device picks the first action that applies:

1. Resume any recorded intent that is not `awaiting-copy`, `waiting` or `remove-held`. A `waiting` group is retried on start, after an acknowledgement for one of its members, and after a local change at a path one of its members needs. A retry takes each member's expected source from its binding's current `baseHash`, and applies only the path change for a member whose binding already holds a later revision. A retry first takes out of the group each member whose target another file the device holds occupies and no member of the group vacates: that member waits alone under rule 2a of section 5.5, at its old path, marked `needsCurrent`, with a blocked item whose `targetPath` is the occupied path, and no step is applied for it, also when the content at the target equals its own (decision AX of 2026-11-27). A group left with no member is removed. A retry that still finds an obstacle for the members that remain leaves the group `waiting` and records nothing new. An absent file is not an obstacle, because FR-144 takes it out of the group. One thing is recorded: the user's file at a member's target that nothing the device knows names, such as one put there while the device was down, is recorded as a new file. A scan compares a waiting member's file at its own path like any bound file, so a change whose event was lost, or that an exclusion kept from being recorded, is recorded and does not keep the group waiting for ever (seed 2483). It compares another bound file, and the file of a queued create, at a member's target the same way (seed 3138).
2. If `firstPullPending` is set, pull from the snapshot cursor. Nothing else is sent until that pull is accepted (FR-120).
3. Retry the outstanding push with the same operation IDs and a higher counter, then every operation queued when the app started (FR-043).
4. Pull, if a pull is due (FR-057). After a page that states more entries remain, the continuation is due as soon as that page is processed (FR-123).
5. Send queued operations in order, at most one in flight per file (FR-026).
6. Upload content named by `content-missing`, then retry.
7. Resolve a `stale` result by merge, or by conflict copy (FR-035). When an operation ends as a conflict copy, the first move or folder move recorded after it on that file follows the copy: its member targets `copy.file` with `copy.revision` as its base, the local file stays where the user put it, and the original's binding returns to the path the user moved from (FR-030, owner decision of 2026-11-22). A delete recorded after it on that file follows the copy too: it targets `copy.file`, never the original (FR-030, FR-143, owner decision of 2026-11-22).
8. Fetch files marked `needsCurrent` when nothing blocks them (FR-049). A missing item whose hold is unresolved blocks the fetch, because `delete-safety` owns that choice.
9. Send a `confirm-held` request for any pending `remove-local-copy` choice (FR-138).
10. Send a report if one is due.

A deferred item waits for its retry timer and does not count as applicable. A due pull runs before any retry of a deferred item.

Before every send, the device commits the new counter and outstanding request in one `device-commit`, then emits `send` (FR-058).

**Reply timer (FR-145, owner decision of 2026-11-22).** Every `send` and every `transfer` carries `replyTimeoutMs` of 30,000 ms. The driver starts the `reply` timer as the effect leaves, with no further effect and no wait, replacing any still running, and the timer's `timer` input names the effect's ID. The device remembers what the timer guards: the outstanding request by its counter, or the transfer, each with the ID of the effect that started the timer. An expiry naming another effect is an earlier timer the driver delivered before replacing it, and changes nothing. A transfer runs only while no sequenced request is outstanding, so the two never need a timer at once and share the one `reply` timer. The matching response, or the transfer's result, disarms it. A response that does not match is ignored and leaves the timer running. Each chunk of a content transfer is its own `transfer`, so the timer counts from the last chunk sent or received. When a `reply` timer fires while its request is still outstanding, the device takes the `connection-lost` path. When it fires while its transfer is still in flight, the device takes that transfer's result as `null`, as for a failed transport, and ignores the late result. Otherwise the timer changes nothing. Each expiry with no valid response since the last one doubles the next retry wait, from 30,000 ms up to 300,000 ms. A matched response or a transfer response ends the back-off. None of this is durable: a restart starts with nothing outstanding and no back-off.

**Reading the server's capabilities (FR-088, FR-094; the spec does not say when a device asks, and this is the conservative reading).** Only a device that supports more than one protocol version asks, so a device with one version sends exactly the traffic it sent before. It asks once per run of its machine, with `send-capabilities` stated at the version it would send at, just before it would choose its first sequenced request (in a reconcile too), and it sends no sequenced request or transfer until the answer is in. The request is not a sequenced request: it carries no counter and no token, and FR-014's one-outstanding-request rule does not cover it. The answer is taken while the device is asking and acted on once the lane is idle: the device sends at the highest version both sides support, or, when they share none, stops, keeps files and queue and tells the user to update, as for `version-unsupported` (Table R). The `reply` timer guards the request as it guards a `send`: its expiry, or a `connection-lost`, takes the lost-connection path, and the device asks again before its next sequenced request, after the retry wait. A matched answer disarms the timer and ends the back-off. None of this is durable: after a restart the device asks again.

### 5.4 Reacting to a rejection

The reaction follows Table R. A response is matched to the outstanding request by `requestCounter`. Any other response is ignored (FR-014).

Before acting on a matched response, the device compares its positions with its own durable state (FR-048). If a page's start has the device's cursor sequence but a different epoch or history check, or the response states a head or seen position below the durable seen position in the same epoch, the device applies nothing and runs a cold-start reconcile.

| Rejection | Reaction |
|---|---|
| `version-unsupported`, `not-authorized`, `envelope-unsupported`, `cold-start-violation`, `identity-conflict` (superseded lineage) | Stop syncing, keep files and queue, tell the user what to do |
| `device-suspended`, `sync-unavailable` | Wait and retry, with no reconcile |
| `request-duplicate` | Ignore and continue under FR-043 |
| `epoch-mismatch`, `nonce-regressed`, `cursor-expired`, `cursor-regressed`, `cursor-outside-history` | Cold-start reconcile (after any hold ends) |
| `identity-conflict` (unverified value) | Treat local sync state as lost and reconcile, naming no lineage |

### 5.5 Applying a pull entry

On receiving a page, the device first commits `seen` raised to the page's `head`, before applying any entry (FR-013). It then applies entries in sequence order. For each entry the first matching rule wins. Each rule writes `appliedSeq` with its binding change.

| # | Condition | Action | Requirement |
|---|---|---|---|
| 0 | The entry's file, or a file at its target path, has a recording in progress or unprocessed events | Wait until that recording has committed or ended and the events received before this entry are processed, then apply the rules below | FR-136 |
| 1 | `entry.seq <= binding.appliedSeq`, or the entry's revision equals `lastAck` | Skip, except the device's own acknowledged `move`: its acknowledgement adopted no base, so it goes on to the rules below. Each never-sent queued item on the file that still names the binding's `base` first takes the entry's revision as its base: an edit, merge, conflict copy or delete when its `derivedFromHash` equals the entry's content hash, and a move member when its `derivedFromPath` equals the entry's path and the entry's content hash equals `baseHash`. Any other item keeps its base | FR-052, FR-026 |
| 1a | `hold-resolved`, or a `conflict-note` with a `holdId` | Clear that missing item and mark `needsCurrent` | FR-037, FR-119 |
| 1b | Any other `conflict-note` | No file change | FR-036 |
| 1c | An entry for a file with a missing item | Keep it missing, mark `needsCurrent` and advance. A `delete` entry instead clears the item and ends the binding | FR-119 |
| 2 | Local content differs from `baseHash`, including at a move's target path, and the file has no `awaiting-copy` intent | Record it as an unacknowledged edit or create, then continue | FR-050 |
| 2a | A local file not bound to this entry's file occupies the entry's target path | Record it under rule 2, leave this file at its old path, mark `needsCurrent` and advance. If the device holds this file at its old path, also record a blocked item at that path with `targetPath` set to the occupied path, and report it (owner decision of 2026-11-22). That item never stops a change to this file from being recorded under rule 2. A file the device has never held gets no item of its own: the occupying file's item stands for it. A local file whose content is a create the device has queued and not sent occupies the path also when its bytes are the entry's: it is not bound to the entry's file (seed 2349). Apply the change after the local file's create is acknowledged, or once no file the device keeps occupies the path. Held files that wait for each other's path in a cycle, all marked `needsCurrent`, with nothing queued, missing or refused and no other file named at their paths, change paths in one group intent through a temporary path, each step expecting its file's `baseHash`; only the paths change, and each is then fetched (seed 461). Clear this file's item when the file is written or moved | FR-050, FR-049, SP-114 |
| 3 | An unacknowledged edit or `awaiting-copy` intent exists for this file | Keep local content, carry it along a move, mark `needsCurrent`. Content the user saved under the device's own rules, never recorded and with nothing queued for the file, is not carried between two paths the rules exclude (decision M). Nor does any pulled move, of the file or of its folder, a fetch or a waiting group carry such content out of the folder the rules exclude (owner ruling of 2026-12-01; user-choices seed 33): it stays, as the user's own file under the rule, and with nothing queued for the file the binding goes to the path the server gave it as one the device never held, so the server's content is fetched there. While an earlier save of the file is queued it stays bound where it is until that save is answered, and the fetch then decides the same, reading the server's path first; a path the rules exclude is recorded as excluded, and a delete ends the file and leaves the content. Content the device knows, held or queued, is carried as before | FR-049, FR-050 |
| 4 | The entry is older than the content held (`seq` below `heldContentSeq`) | Keep content. Apply the path change unless `lastAck` is later | FR-052 |
| 5 | The device cannot represent the path, or it is excluded, or the file is too large | Record a quarantine, exclusion or placeholder. A move of a file the device holds at a synced path into a path its selective-sync rules exclude is applied instead: commit a `move` intent with `expectedSource` set to `baseHash` and `expectedTarget` set to `absent`, and apply it. No content is downloaded. The commit that finishes the intent makes the binding a tombstone with `appliedSeq` raised and records an `excluded` exclusion at the new path, so the file leaves the synced set on this device. The local copy is never removed. Rule 2a still applies to the target first. Under rule 3, kept content stays at its path until no unacknowledged edit remains, and the fetch of the current revision then moves it and ends its syncing the same way. Under rule 1c, a missing file keeps its binding and missing item, an exclusion is recorded at the new path, and the file is not fetched there; if it returns, it is moved then. A folder-move member follows the same rule when its group finishes (owner decision of 2026-11-22) | FR-049, FR-045 |
| 6 | A local file at an ancestor or descendant path blocks the write | Keep it, record a blocked item, mark `needsCurrent` | FR-049 |
| 6a | A `delete` entry | Commit a `remove` intent with `expectedSource` set to `baseHash` and `expectedTarget` set to `absent`, set `started` and apply it. Then commit the binding as a tombstone with `appliedSeq` raised. A failed expectation keeps the file and records its content as an edit | FR-050, FR-052 |
| 6b | A `move` with no content change | Commit a `move` intent with `expectedSource` set to `baseHash` and `expectedTarget` set to `absent`, apply it, then commit the pending path into the binding. No content is downloaded | FR-050, FR-052 |
| 7 | Content is needed | Download and verify with `hash-content`. After 3 failures try the current revision, and if that also fails record a blocked item | FR-049, FR-053, FR-136 |
| 8 | Otherwise | Stage the verified content. A change of both path and content uses one `write` intent whose `toPath` is the new path. Commit the intent with the binding's pending values, leaving `base` and `baseHash` unchanged. Set `started`, apply the intent, then commit the pending values into the binding and remove the intent | FR-041, FR-052, FR-125 |

An acknowledgement does not raise `appliedSeq`, because it must not mark any other entry as applied (FR-052). An acknowledgement of the device's own edit of a file with a blocked item for a refused path neither clears that item nor moves the file: an acknowledged edit is no fix of the path. An acknowledged delete, move or folder move of the file by this device clears the item (FR-041, FR-044, owner decision of 2026-11-22). So do the other ends FR-044 lists: a `delete-stale` answer to the user's delete of the file (decision AN of 2026-11-24), a `delete` entry that ends the file's binding under rule 1c, 3 or 6a, unless the file keeps an exclusion record (decision AV of 2026-11-26), a `hold-resolved` entry applied under rule 1a, though not a conflict note that names the hold (decision BC of 2026-11-29), and the file's local content becoming a conflict copy (FR-030). Each of them also ends the file's refused queued moves, and a refused folder move keeps its other members. After a fix, a `delete` entry, a `hold-resolved` entry or a `delete-stale` answer, the device reads the paths the items stood at again, so that content withheld there is recorded. After a `delete-stale` answer nothing there is read as that file's save, because the user deleted its local file: what stands there is a new file. A `delete-held` answer leaves the items in place, but they withhold no new file's save from then on and their paths are read again (decision BM of 2026-11-30).

**Applying a folder move.** The device first receives every member, across continuation pages. Rules 2a and 6 do not count a file that another member of the same entry moves away. The device writes one group intent for the whole entry and orders members so that each target is vacated first. Members in a cycle, and a member whose source is an ancestor or descendant of its target, first move to a temporary path outside the vault, named from the sequence and member index. A member deferred by rule 2a stays at its old path, and any member whose target is that path is deferred too. A crash resumes the group from its recorded step. A single move is a group of one.

A failed expectation on one member does not stop the group. A member whose source is absent follows FR-144. Any other member's differing content is recorded as an edit or create, and the member is deferred at its current path, together with every member whose target depends on that path. A member already at a temporary path whose target is no longer available moves back to its source path. If that source is also occupied, the temporary copy is discarded, because the server holds that content, and the member is marked `needsCurrent`. Every other step completes, and each completed member's pending values move into its binding. Deferred members stay in a new `waiting` group intent and are applied together when their obstacles clear, and an acknowledgement for one of them leaves its move to that group. A member whose target another file the device holds occupies, with no member of the group vacating it, does not go on waiting in the group: a retry takes it out, and it waits alone under rule 2a (section 5.3, decision AX of 2026-11-27). A member whose local content the server has not acknowledged never moves to a temporary path: every member of its cycle is deferred until that content is acknowledged. A later entry for a member of a `waiting` group removes that member from the group, and the rules above then decide that entry. A group with no members left is removed.

The cursor is saved in one `device-commit` at the end of a fully processed page. A folder move spanning pages advances the cursor only after its last member (FR-054).

### 5.6 Cold-start reconcile

Steps follow FR-066, in this order: record the cold-start ID, begin, read the manifest, bind by hash, offer, download, finish in one atomic step, then pull. The finish step sets `firstPullPending`, so a crash before the pull still leads to the pull first (FR-120). Before replacing or writing a local file, the device confirms the file still has the expected hash, and offers the new content if it does not (FR-071). If the server reports `snapshot-expired`, the device keeps every local file and begins again (FR-121). Recording the cold-start ID also removes every `awaiting-copy` and `waiting` intent and drops their pending values.

### 5.7 Held-item and missing-item choices

| Item | Choice | Effect |
|---|---|---|
| Held | `keep` | Nothing changes. Always available |
| Held | `remove-local-copy` | The user's explicit action. First send `confirm-held` for the item's `contentHash` (FR-138). On a `held` answer in the current epoch, commit a `remove-held` intent with `expectedSource` set to the item's `contentHash` and `expectedTarget` set to `absent`, then apply it and clear the item. On a `not-held` answer, keep the file, clear the item and queue the file as a new local file. With no answer, remove nothing, keep the item and tell the user once per choice with `notify-user` code `held-item`, reason `not-confirmed`; a retry that fails again tells nothing more. If the file's content has changed, the file stays and becomes a new local file (FR-074) |
| Missing | `keep` | Nothing changes. Always available |
| Missing | `download-again` | Offered only when the item has no unresolved hold and no refusal of the file's own move stands, and the server does not hold the file where the rules exclude it; otherwise ignored, and but for a hold `notify-user` `missing-item` (reason `move-refused` or `excluded`) is emitted. Mark the file `needsCurrent`, and clear the item once the file is written |
| Kept copy | `keep`, `send` | The local copy of a file the server deleted while the rules excluded it (data-model `keptCopies`, owner ruling of 2026-12-01). `keep` changes nothing. `send` ends the row and the file at the path is recorded as a new file |

One bulk action applies `keep` or `remove-local-copy` to every held item, with a separate intent and hash check for each (FR-118). No choice ever sends a delete or move to the server (FR-134). The kernel's ghost ledger records each confirmation and each `remove-local-copy` as the named exemption in INV-3. A pending choice is volatile, so a restart drops it and the item stays held. A choice that arrives during a cold-start reconcile waits until the first pull after the reconcile has been accepted.

## 6. Crash semantics

A crash at a boundary discards the machine and in-flight effects. The doubles then apply these rules.

| Item | On crash |
|---|---|
| Server `commit` not yet flushed | Lost entirely |
| Server `commit` flushed | Kept entirely |
| `store-content` or `put-chunk` not yet flushed | Lost, and never reported as received |
| `apply-plain-file` in progress | The temp file may exist, or the rename may be complete but not flushed. Startup step 3 completes it from the blob store |
| Lane inputs waiting to start | Lost. Their sources resend them |
| `stage-content` not yet flushed | Lost. No queue item names the bytes yet |
| `device-commit` | All or nothing |
| `vault-apply` in progress | Resumed from the intent. The path holds the old bytes, the new bytes, or, on a platform that tears writes, bytes that match neither. A `started` write that finds such bytes leaves them at the path, queues a conflict copy, and finishes from the staged content only after that copy is acknowledged (FR-125) |
| Messages in flight | Delivered or lost as the schedule decides |

Staged content no queue item names does not survive a crash, and `device-state-loss` destroys all of it. Neither is a durable copy of the user's version. If the user overwrites or deletes the file while the device is down, that version is lost, and the device records what it finds on disk at restart, or offers it in the cold-start reconcile that follows a lost store (FR-068). The kernel exempts the lost version under INV-7 (owner decision of 2026-11-22).

The named crash points are listed in [simulation-kernel.md](./simulation-kernel.md#4-crash-point-catalogue).
