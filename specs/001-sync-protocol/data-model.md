# Data Model: Sync Protocol (feature 001)

**Date**: 2026-11-18 | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md)

This document defines the protocol's logical data. In this feature it lives in in-memory doubles. `server-storage-and-retention` maps the server entities to SQLite and `obsidian-plugin-client` maps the device entities to device storage, and both must keep every field, rule and atomicity boundary given here.

**Durability classes.** **D** means the value survives a crash once its transaction is flushed. **V** means volatile: it is lost on a crash and must be rebuildable.

---

## 1. Primitive types

### 1.1 Numbers

JavaScript numbers are exact only up to 2^53 - 1. Each server start moves the next sequence forward by 2^32 to 2^33 (FR-115), so sequences must never be held in a JavaScript number.

| Type | Range | In memory | On the wire | In SQLite (later feature) |
|---|---|---|---|---|
| `Seq` (sequence, head, floor) | 0 to 2^63 - 1 | Branded `bigint` | Decimal string | `INTEGER`, always read as `BigInt` |
| `Counter` (nonce counter) | 0 to 2^63 - 1 | Branded `bigint` | Decimal string | `INTEGER`, always read as `BigInt` |
| `SafeCount` (entry counts, lag, member offsets, page sizes) | 0 to 2^53 - 1 | `number`, checked | JSON number | `INTEGER` |
| `ByteSize` (file size, offset, chunk size) | 0 to 2^53 - 1 | `number`, checked | JSON number | `INTEGER` |
| `ChunkIndex` | 0 to 2^53 - 1 | `number`, checked | JSON number | `INTEGER` |
| `ServerTimeMs` | 0 to 2^53 - 1 | `number`, checked | JSON number | `INTEGER` |

**Rules**

- **N1.** The decimal string grammar is `^(0|[1-9][0-9]{0,18})$`, and the value must be at most 2^63 - 1. Anything else is a malformed request.
- **N2.** A checked `number` must satisfy `Number.isSafeInteger(value)` and `value >= 0` at decode time. Anything else is a malformed request.
- **N3.** `Seq` and `Counter` are never converted to `number`, including for comparison, logging or display arithmetic. TypeScript rejects mixed `bigint` and `number` arithmetic. `repo-checks boundaries` also rejects `Number(`, `parseInt(` and `parseFloat(` in core packages, except inside the codec module that validates checked numbers.
- **N4.** Lag and "entries remaining" are counts of journal entries returned by the store. They are never computed by subtracting sequences (FR-115).
- **N5.** The restart gap is drawn uniformly from the inclusive range 2^32 to 2^33 by rejection sampling over 64 random bits, using `bigint` arithmetic throughout. The gap is a secondary measure, and no safety property depends on it. Safety after a restore comes from the history check (section 1.3).
- **N6.** If assigning a sequence would reach 2^63 - 1, the server assigns nothing, enters a sync hold with reason `sequence-exhausted` and alerts the owner, so the last sequence assigned is 2^63 - 2 and the stored next sequence stays a valid sequence (decision of 2026-11-22). That hold ends only by an owner recovery that `server-storage-and-retention` owns, and leaving it runs startup steps 2 to 5 (FR-131). At the maximum gap this takes about 2^30 server starts.
- **N7.** Canonical byte encoding writes `Seq` and `Counter` as 8 bytes, big-endian.

### 1.2 Identifiers

| Type | Format | Source | Why |
|---|---|---|---|
| `OperationId` | 16 random bytes, unpadded base64url (22 characters) | Device | FR-019 needs at least 128 random bits. A version 4 UUID has 122 |
| `FileId`, `RevisionId` | 16 random bytes, unpadded base64url | Server | FR-001 and FR-004: never issued twice, even after a rollback |
| `LineageId`, `ColdStartId`, `HoldId` | 16 random bytes, unpadded base64url | Server, except `ColdStartId` from the device | Unique without coordination |
| `EpochId` | Version 4 UUID, lowercase | Server | The constitution names a UUID |
| `ContentHash` | `sha256:` followed by 64 lowercase hex characters | Device and server | Collision-resistant hash of exact bytes |
| `HistoryCheck` | 32 bytes, unpadded base64url | Server | See section 1.3 |
| `AuthTag` | 32-byte HMAC-SHA-256, unpadded base64url | Server | See section 1.3 |
| `VaultPath` | Relative path, original spelling preserved | Device | Validated by the path interface |
| `CanonicalKey` | Opaque string from the path interface | Path interface | FR-108 |

### 1.3 Authenticated values

| Type | Fields | Tag covers |
|---|---|---|
| `SignedEpoch` | `epoch`, `tag` | Domain, vault, device, epoch |
| `SignedLineage` | `lineage`, `epoch`, `tag` | Domain, vault, device, lineage, epoch |
| `JournalPosition` | `seq`, `check`, `epoch`, `tag` | Domain, vault, device, epoch, `seq`, `check` |
| `RevisionRef` | `revision`, `epoch` | Not authenticated. The epoch is compared in check 5 (FR-005) |

```text
check(n) = SHA-256("obsidockd/v1/chain" || check(n-1) || u64be(seq) || entryDigest)
check(0) = SHA-256("obsidockd/v1/genesis" || vaultId)
tag      = HMAC-SHA-256(secret, domain || length-prefixed fields)
```

- **A1.** The secret stays behind the crypto port. It never appears in machine state, effects, traces or messages.
- **A2.** A tag is bound to one device, so a position issued to device A fails check 4a when presented by device B (FR-010).
- **A3.** Every revision reference given to a device carries the epoch of the response that carries it (FR-005).
- **A4.** A sync position is the triple (epoch, sequence, history check), and positions are unique. A sequence may be issued again only after a restore, and it then carries a different history check. Any position whose history check does not match the server's history is rejected, and the device runs a full reconcile with no deletes (Principle III, O10).

`entryDigest` is the SHA-256 of the canonical encoding of the whole journal entry: kind, `fileId`, members, operation ID, `autoMerged`, `holdId`, `envelope`, and for every revision its ID, file ID, parents, content hash, size, path, state and origin. The chain covers every entry, so two histories that differ anywhere up to a sequence have different history checks at that sequence.

---

## 2. Server entities

### 2.1 ServerMeta (one record, D)

| Field | Type | Rule |
|---|---|---|
| `currentEpoch` | `EpochId` | Flushed before any response carries it (FR-116) |
| `secretGeneration` | `SafeCount` | Starts at 1. Increases only when a lost secret is replaced |
| `secretReplaced` | boolean | When true, values that fail check 4a get `epoch-mismatch` (note to Table R) |
| `syncHold` | `SyncHold` or null | Survives restart (FR-080) |
| `evidenceAcceptPending` | boolean | Set in the commit of a new epoch after a detected or confirmed restore, and cleared after `accept-journal`, so a crash between them cannot assign another epoch (FR-078) |
| `devicesSuspendedSince` | `EpochId` or null | Set by a restore, rollback or `rebuild-journal`. Cleared when the owner confirms the device list. While set, check 3 fails for a token whose `issuedUnderEpoch` differs from the current epoch (FR-083) |

### 2.2 EpochRecord (D)

| Field | Type | Rule |
|---|---|---|
| `epoch` | `EpochId` | Primary key. Never reused (FR-077) |
| `status` | `current` or `earlier` | Exactly one record is `current` |
| `origin` | `issued` or `recorded-from-request` | `recorded-from-request` holds an authentic epoch learned from a rejected request (FR-116, SP-232) |
| `cause` | `first-start`, `restore-detected`, `restore-confirmed`, `rebuild-journal`, `secret-lost` | For the owner's record |
| `createdAt` | `ServerTimeMs` | Server clock |

### 2.3 Vault (D)

| Field | Type | Rule |
|---|---|---|
| `vaultId` | string | Primary key |
| `nextSeq` | `Seq` | Advanced by the gap at each start before any assignment (FR-115). Strictly increases |
| `head` | `Seq` | Highest flushed entry |
| `headCheck` | `HistoryCheck` | Chain value at the head |
| `entryCount` | `SafeCount` | Retained entries. Lag is computed from entry counts (N4) |

The retention floor is not stored here. It comes from the retention interface (Table H).

### 2.4 File (D)

| Field | Type | Rule |
|---|---|---|
| `fileId` | `FileId` | Primary key. Assigned by the server at first commit (FR-001) |
| `vaultId` | string | |
| `path` | `VaultPath` | A changeable attribute (FR-002) |
| `canonicalKey` | `CanonicalKey` | At most one live file per key per vault (FR-031, FR-032) |
| `state` | `live` or `deleted` | |
| `latestRevision` | `RevisionId` | Used by Table D row 3 |
| `latestContentRevision` | `RevisionId` | Latest content-changing revision (FR-006). Used by Tables E and M |
| `latestPathRevision` | `RevisionId` | Latest path-changing revision (FR-006). Used by Tables V and B |
| `conflictCopyOf` | `{ fileId, canonicalKey }` or null | Set on a conflict copy. Needed by FR-030 and Table K row 3 |
| `lastAppliedRevision` | `RevisionId` or null | The last revision written to this file's plain path. `applyPlainFile` sets it in the same atomic step that marks the change `applied`. A "server disk" revision uses it as its base (FR-038) |

### 2.5 Revision (D)

| Field | Type | Rule |
|---|---|---|
| `revisionId` | `RevisionId` | Primary key. Never reused (FR-004) |
| `fileId` | `FileId` | |
| `parents` | `RevisionId[]` | Includes the file's latest revision at commit and any named base (FR-003) |
| `contentHash` | `ContentHash` | For a delete revision, the hash of the content being deleted, so it stays restorable |
| `size` | `ByteSize` | |
| `path` | `VaultPath` | |
| `canonicalKey` | `CanonicalKey` | Lets Table K row 6 find retained revisions once recorded at a key |
| `state` | `live` or `deleted` | |
| `changes` | Set of `content` and `path` | FR-006 classification. A revival or restore that changes the path has both |
| `origin` | `device`, `server-disk`, `web`, `api`, `restore` | FR-038 |
| `operationId` | `OperationId` | Server-generated for non-device origins |
| `seq` | `Seq` | The journal entry that created it |
| `fileOrdinal` | `SafeCount` | Position in this file's line of revisions, starting at 1 and rising by 1. In a `merged` outcome the device-version revision takes the lower ordinal and the merged revision the next one |
| `role` | `current`, `device-version` or `merged` | A `merged` outcome writes a `device-version` and a `merged` revision atomically (FR-029) |
| `envelope` | null | Reserved. Must be empty (FR-092) |

**Ancestry.** A file's revisions form a line ordered by `fileOrdinal`. "Follows B" in Tables E, M and V means a revision of that file with a `fileOrdinal` above B's. Revisions are never ordered by `seq`, because both revisions of a `merged` outcome share one sequence.

### 2.6 JournalEntry (D)

| Field | Type | Rule |
|---|---|---|
| `vaultId`, `seq` | string, `Seq` | Primary key. Strictly increasing and never reused within an epoch (FR-007) |
| `kind` | `create`, `edit`, `merge`, `conflict-copy`, `revival`, `move`, `folder-move`, `delete`, `conflict-note`, `hold-resolved`, `restore`, `server-disk` | Key Entities |
| `fileId` | `FileId` or null | Set on `conflict-note` and `hold-resolved` entries, so the file's timeline can be built after the operation record expires (FR-036) |
| `revisions` | `RevisionId[]` | Empty for `conflict-note` and `hold-resolved` |
| `members` | `{ fileId, revisionId, fromPath, toPath }[]` | Only for `folder-move`. One entry at one sequence (FR-033) |
| `operationId` | `OperationId` | |
| `autoMerged` | boolean | True for a `merged` outcome (FR-029) |
| `holdId` | `HoldId` or null | Set on `hold-resolved`, and on the `conflict-note` written when an accepted hold has gone stale, so the device can clear its missing item (spec defect D4) |
| `device` | `DeviceId` or null | The device whose push, cold-start offer or accepted held delete made the entry: an accepted hold's `delete` or `conflict-note` takes the hold's `deviceId`. Null for a server-disk, web, API or restore change, for `hold-resolved`, for a delete the web UI or the API asked for and the guard held, and for an entry committed before this field existed, which reads as null. It is stored with the entry alone: no served entry carries it, it is in no entry digest, and no decision reads it |
| `envelope` | null | Reserved (FR-092) |

An entry is visible to a pull only after its content, entry and operation record are flushed (FR-009). Committed entries are never rewritten (FR-011).

### 2.7 PositionRecord (D)

| Field | Type | Rule |
|---|---|---|
| `vaultId`, `seq` | string, `Seq` | Primary key |
| `check` | `HistoryCheck` | Chain value at this sequence |

A position record is kept from the retention floor to the head, **including when compaction has removed the journal entry at that sequence** (FR-010, FR-012). A position below the retention floor is not checked against history (FR-079) and continues to check 8. At or above the floor, a missing record means the position is not in the current history. Creating a vault writes the record for sequence 0 with `check(0)`.

### 2.8 OperationRecord (D)

| Field | Type | Rule |
|---|---|---|
| `vaultId`, `operationId` | string, `OperationId` | Primary key |
| `kind`, `target`, `base`, `contentHash` | Frozen fields | A retry with any different value gets `operation-id-reused` (FR-023) |
| `outcome` | Table O outcome | Never `content-missing`, `retry-later` or `operation-id-reused` (FR-022, FR-025) |
| `result` | Version-neutral result fields | The response encodes them for the request's version and qualifies references with the current epoch (FR-005, FR-022, FR-091) |
| `decidedAtHead` | `Seq` | Kept at least until this falls below the retention floor (FR-024) |

**Atomicity.** The record commits in the same transaction as any journal entry it creates (FR-022). Records for outcomes with no journal entry, such as `stale`, are also flushed before the result is sent, so a retry always sees the same outcome.

**Which changes have a record.** A device operation has one, and so does a web UI or API create, edit, move or delete, under its server-generated operation ID (FR-038). A web or API record has the same fields and outcomes as a device operation of the same kind: `target` is the named base's file, or the named path when the base names no file the vault knows, and `base` is the base the initiator named. A disk finding committed by the disk watcher, startup or "Use the disk version", and an owner action such as Accept, Restore, or a restore or undo, has no `OperationKind` and commits no record of its own. This is the current rule by owner decision of 2026-11-22. A restore of one file that Table E decides `stale` commits its conflict copy with no record either (FR-038, 2026-11-23).

### 2.9 DeviceRecord (D)

| Field | Type | Rule |
|---|---|---|
| `deviceId`, `vaultId` | string | Primary key. One token is scoped to one vault |
| `currentLineage` | `LineageId` or null | |
| `lastCounter` | `Counter` or null | Cleared by cold-start begin (FR-062) |
| `lastRequestDigest` | 32 bytes or null | Detects `request-duplicate` (FR-059) |
| `lastDeclaredCursor` | `Seq` or null | Only what the device declared (FR-061). Cleared by cold-start begin |
| `reconcileOpen` | boolean | Set by cold-start begin and cleared in the acceptance transaction of the first accepted `pull`. A `push` while it is true fails check 12 (FR-120) |
| `cursorAdvancedAt` | `ServerTimeMs` | Written in the acceptance transaction when the declared cursor advances. For the "behind" flag (FR-106) |
| `lastAckAt` | `ServerTimeMs` | Written in the commit that records an acknowledging outcome for this device. For the "behind" flag on a stuck queue (FR-106) |
| `report` | Queue, blocked, held and missing counts, last error, versions | FR-104 |
| `lastContactAt` | `ServerTimeMs` | Server clock (FR-008, FR-105) |
| `lastRejection` | Code or null | May be written on a rejected request with a valid token (FR-015) |
| `flags` | Set of `behind`, `beyond-retention` | Clears when the condition ends (FR-106) |

**Purity rule (INV-8).** On a rejected request, only `lastContactAt` and `lastRejection` may change.

### 2.10 LineageRecord and ColdStartRecord (D)

| Entity | Fields | Rule |
|---|---|---|
| `LineageRecord` | `lineage`, `deviceId`, `epoch`, `status` (`current` or `superseded`) | Every issued lineage is kept (FR-116). Flushed before the response (FR-062) |
| `ColdStartRecord` | `deviceId`, `coldStartId`, `lineage`, `epoch` | A repeated begin returns the same lineage (FR-062, SP-125) |

### 2.11 UploadSession (D)

| Field | Type | Rule |
|---|---|---|
| `vaultId`, `deviceId`, `contentHash`, `epoch` | | One session belongs to exactly these (FR-098) |
| `chunkSize`, `totalSize` | `ByteSize` | |
| `received` | Set of `ChunkIndex` | Only chunks whose hash verified (FR-097) |
| `lastActivityAt` | `ServerTimeMs` | Valid for at least 7 days since the last chunk (FR-099) |

### 2.12 DeleteHold (D)

| Field | Type | Rule |
|---|---|---|
| `holdId` | `HoldId` | Primary key |
| `vaultId`, `fileId`, `base`, `operationId`, `deviceId` | | The delete that was held. A held web UI or API delete names the server itself as its requester, and the hold does not record which of the two issued it, so the delete revision an Accept commits has the origin `web` for both, and `device` for a device's delete (FR-037, decision AE of 2026-11-23, kept as built) |
| `state` | `pending`, `accepted`, `accepted-stale`, `restored` | `pending` never times out (Principle IV, SP-251) |

### 2.13 SyncHold (part of ServerMeta, D)

| Field | Type | Rule |
|---|---|---|
| `reason` | `restore-suspected`, `wrong-volume`, `journal-unusable`, `rebuild-running`, `sequence-exhausted` | Named in `sync-unavailable` |
| `startedAt` | `ServerTimeMs` | |
| `evidenceEpochs` | `EpochId[]` | Epochs carried by or bound to the rejected request, recorded as earlier when the owner confirms (FR-116) |

### 2.14 PendingPlainChange (D)

| Field | Type | Rule |
|---|---|---|
| `vaultId`, `seq`, `fileId`, `ordinal` | | Written in the commit transaction. A change that puts a restored old copy back has no journal entry of its own, so it takes the vault's `head` as its `seq` and the next `ordinal` for that `seq` and file. Changes apply in order of `seq`, then `ordinal`. A change that puts a missing file back for the owner's restore of its newest version is made the same way (FR-141) |
| `action` | `write`, `remove`, `move` | Folder moves produce one per member |
| `fromPath`, `toPath`, `contentHash` | | Enough to finish the change from the blob store after a crash |
| `state` | `pending` or `applied` | Becomes `applied` only after the file and directory are flushed. A failure stays `pending`, is retried and alerts the owner |
| `preservedDiskHashes` | Set of `ContentHash` | Added to by each commit that preserves displaced disk content as a revision, a conflict copy or a retained restored old copy, or by an `already-present` decision naming an existing copy. The step may overwrite a file changed on disk only when the disk holds exactly one of these hashes (FR-137) |
| `lastResult` | `io`, `disk-changed` or null | The cause of the step's last failed attempt, kept by the store. `applyPlainFile` writes it durably when an attempt returns `failed`, and a later failed attempt replaces it. A `waiting` result leaves it unchanged, and a change to the disk leaves it unchanged until the next attempt. It is null until an attempt fails, is cleared in the atomic step that marks the change `applied`, and is never carried by a `CommitTransaction` or returned by `readPending` |

**Which changes close a vault (FR-027, FR-135, Table R check 4).** `plainFilesPending` is true while the vault has a change that was already `pending` when the server last started, unless one of these holds:

- Its `lastResult` is `disk-changed`, because the disk check decides that file.
- It touches a path, or an ancestor or descendant of a path, of an earlier unapplied change that is exempt under this list, so it follows the step it waits for.

A change committed after the server started never closes the vault, even when its step fails, because a failed change must not withhold the result (FR-027). If it is still `pending` at the next start, it counts from then on. The store works out at each start which changes were pending, so that needs no field of its own.

The closure ends in the atomic step that marks the last such change `applied`, so the next `readRequestFacts` reports false, with no further commit. A change left unfinished at startup whose `lastResult` is `io` keeps the vault closed until a retry applies it or returns `disk-changed`.

Members of one entry are applied as a group. A source that equals, or is an ancestor or descendant of, another member's target or the member's own target first moves to a temporary name outside the vault tree. A change is not applied while an earlier pending change touching either of its paths is unapplied.

### 2.15 UndoPoint (D)

| Field | Type | Rule |
|---|---|---|
| `undoPointId` | 16 random bytes | Primary key |
| `vaultId`, `position` | string, `JournalPosition` | The head when the restore started. The vault's state at this position is read from revisions, and its position record is kept until the undo point is deleted |
| `restorePosition` | `JournalPosition` | The position the restore targeted |
| `seenHead` | `Seq` | The head the owner saw when choosing the restore, which the restore action carries. Each file's Table E base is its revision at this head. Never above `position` and never below `restorePosition` (FR-126, owner decision V of 2026-11-23). A record with none is read as `position` |
| `restoreJobId` | 16 random bytes | The restore job this undo point belongs to. An undo uses it to find which files the restore changed |
| `createdAt` | `ServerTimeMs` | For the owner only. There is no automatic expiry (FR-129) |

Every revision live at `position` is protected from retention until the owner deletes the undo point. Deleting it removes this record only.

### 2.16 VaultRestoreJob (D)

| Field | Type | Rule |
|---|---|---|
| `jobId` | 16 random bytes | Primary key. Each file's operation ID is the first 16 bytes of the SHA-256 of a domain label, `jobId` and `fileId`. The conflict copy made by an undo uses a second operation ID, derived the same way with the label `undo-copy` |
| `kind` | `restore` or `undo` | |
| `vaultId`, `undoPointId` | | One unfinished job per vault |
| `nextFile` | Page token or null | Resume point. A repeated file returns its operation record |
| `state` | `running` or `finished` | |
| `listed` | File IDs with reasons | Files kept for the owner to review, including the reason `content-not-held` (FR-126, FR-128) |

### 2.17 DiskFindingRecord (D)

| Field | Type | Rule |
|---|---|---|
| `findingId` | 32 bytes | Primary key. The SHA-256 of the vault, path, category, content hash and `occurrence`, so finding the same open difference again after a restart adds no second record |
| `occurrence` | `SafeCount` | Starts at 1, and rises by 1 each time the same difference returns after its earlier record ended |
| `vaultId` | string | |
| `category` | `genuine-edit`, `new-file`, `restored-old-copy`, `missing`, `unreadable`, `emptied`, `symlink`, `canonical-collision` | The `DiskFinding` category (FR-132) |
| `path` | `VaultPath` | |
| `fileId` | `FileId` or null | Null for a new file |
| `contentHash` | `ContentHash` or null | The content found on disk, when it could be read. Stored before the record commits and protected from retention while the record is `held` or `flagged` (FR-139) |
| `baseRevision` | `RevisionId` or null | The last revision written to this path when the content was found. "Use the disk version" commits on this base (FR-139) |
| `state` | `held`, `flagged`, `applied`, `resolved` | `held` waits for the owner with no time limit. `flagged` is listed for the owner and creates no revision. `applied` means the finding's revision is committed. `resolved` means the disk matches the journal again, or a later commit has written a file recorded as `missing` (FR-141). A `restored-old-copy` record stays `flagged` until the owner acts |
| `unavailableReason` | string or null | Why "Use the disk version" cannot use this finding, such as a missing file or content no longer available |
| `foundAt` | `ServerTimeMs` | Server clock |

---

## 3. Device entities

All device entities carry the same `storeStamp`. Each logical store holds one stamp record written when it is created. A missing stamp record means that store is lost. If stamps disagree, or a required entity is absent, the device treats its sync state as lost and runs a cold-start reconcile (FR-063, SP-262).

### 3.1 DeviceSyncState (one record, D)

| Field | Type | Rule |
|---|---|---|
| `storeStamp` | 16 bytes | Written when the store is created |
| `epoch` | `SignedEpoch` or null | Null before the first reconcile finishes |
| `lineage` | `SignedLineage` or null | |
| `counter` | `Counter` | Durably recorded before each send (FR-058) |
| `cursor` | `JournalPosition` or null | Saved only at the end of a fully processed page (FR-049) |
| `seen` | `JournalPosition` or null | Highest position received. Durably raised before the device changes any file, binding or queue item because of the response that carried it (FR-013) |
| `outstanding` | `{ counter, kind, operationIds }` or null | At most one (FR-014). Survives restart (FR-043) |
| `lastPull` | `{ atHead, epoch }` or null | Used to decide *synced* (FR-107) |
| `firstPullPending` | boolean | Set in the finish step of a reconcile. The next sequenced request must be the pull, and it clears when that pull is accepted (FR-120) |
| `coldStart` | `ColdStartProgress` or null | |
| `offeredCopies` | List of `{ path, contentHash, copy: { file, path, revision }, copySeq, through }`, optional (absent means none) | Written by the finish step of a reconcile from the decided offers, of local files and of queued content (seed 3400), answered `conflict-copy`, or `already-present` naming a copy, when no binding that holds content stands at the offered path, the copy's file has no binding and the copy's path is synced (FR-073). Read where a local file is first recorded as a new file at that path: if it still holds `contentHash`, the file is bound as the copy (moved to the copy's path) and nothing is sent; any other content is a new file (FR-071). Ends when it is used, when the file there holds other bytes, is gone, or another file holds the path, when the copy's file is bound another way or the cursor reaches `through`, and when a reconcile begins |
| `keptCopies` | List of `{ file, path, contentHash, told, unconfirmed? }`, optional (absent means none) | Written when a server file's delete ends its `excluded` record (FR-045, owner ruling of 2026-12-01): where the device put its own copy and the content it held, else the record's path and content. Written too when a pulled delete reaches a file the device still holds bound, untouched, with nothing queued or pending, at a path its rules exclude: the binding ends and the local copy stays. While the local file at `path` holds exactly `contentHash`, no binding or intent needs the path and the file is not live here again, a reading of it records nothing and a reconcile does not offer it; the first such reading tells the user (`kept-copy`) and sets `told`. A row ends with other content recorded at its path, a delete or move of the user's there or of a folder holding it, a listing with no file there, or the user's choice `send`. A reconcile keeps it; a lost store loses it. A reconcile that begins also writes a row, marked `unconfirmed` with the epoch the device held the file in, for every file it holds at a path its rules exclude and has not recorded missing: the reconcile drops the binding and offers nothing there (FR-066), so a delete the device never pulled would leave no trace (seed 3676). An unconfirmed row says nothing. It ends when begin is answered under another epoch or the manifest lists its file; the manifest's last page confirms the rows left, which removes the mark |
| `followedMissing` | List of file IDs, optional (absent means none) | The missing files whose item went to its path with the server's move of the file (FR-119): the file never stood there on this device. A scan takes a file it finds there for the user's new file (decision AA), not for the missing one returning (decision F2), unless it holds the content the device knows of the missing file. An entry ends with its item; a reconcile that begins clears the list (user-choices seed 1160) |
| `presentOverHold` | List of file IDs, optional (absent means none) | The files whose delete the server holds (FR-074) and which the server named in an `already-present` answer to this device's create at their path: it has the held file there with the created bytes. When the device next reads exactly those bytes at the path, the file has returned and its missing item ends; other bytes there stay a new file's. Ends with the missing item. Cleared when a reconcile begins |
| `downloadAgain` | List of file IDs, optional (absent means none) | The missing files the user chose to download again (FR-134). Written in the commit that marks the file `needsCurrent`, so an acknowledgement of one of its saves leaves it marked, also after a restart. A file leaves the list when its missing item ends, and the list is cleared when a reconcile begins |

### 3.2 Binding (D)

One binding links a local file to a server file.

| Field | Type | Rule |
|---|---|---|
| `fileId` | `FileId` | Primary key |
| `path`, `canonicalKey` | `VaultPath`, `CanonicalKey` | Local spelling is kept. Updated in the `device-commit` that records a user's move, so they always name the file's current local path (FR-130) |
| `base` | `RevisionRef` | The revision the local content is based on |
| `baseHash` | `ContentHash` | Changes only when the device holds that content (FR-052) |
| `heldContentSeq` | `Seq` | Sequence of the revision whose content is held. An entry for this file with a lower sequence is an ancestor and must not change content (FR-052) |
| `lastAck` | `{ revisionId, seq }` or null | Used to skip the device's own entries (FR-052). A `committed` move sets it and leaves `base` unchanged, so the move's entry is still applied and moves the items queued on the file onto its revision (machine-interface section 5.5, rule 1; FR-026) |
| `appliedSeq` | `Seq` | Highest sequence whose effect on this binding is durably applied. Written in the same `device-commit` as the binding change. An acknowledgement does not raise it. A deleted file's binding stays as a tombstone until the cursor passes the delete |
| `needsCurrent` | boolean | Fetch the server's current revision when no local obstacle remains (FR-049) |
| `pending` | `{ base, baseHash, heldContentSeq, appliedSeq, path, canonicalKey }` or null | Values that take effect only after the matching intent has been applied (FR-052) |
| `leftover` | optional `{ path, contentHash, after }`; `after` is a `Seq` or null | A local file the device wrote for this file at `path`, holding `contentHash`, that no longer stands for it: a conflict copy a pull brought before the device's own conflict copy was acknowledged as that file (`already-present`), when the user's delete is queued for the copy or the user's move follows it (FR-030, decision C, option A2 of 2026-11-22). Never recorded as a change while it stands. The acknowledgement of the file's delete or move sets `after` to its entry's sequence; once the cursor passes `after`, so that the journaled change has reached the device (INV-3), one `device-commit` drops the field and records an intent: a `remove` of the file, or a `move` onto the user's file at the binding's path, which holds the same bytes. Absent means none, so stores written before the field load unchanged |
| `localPathOnly` | optional boolean | Set on a binding that conflict-copy adoption made never held (`needsCurrent` set, `lastAck` null, `heldContentSeq` 0) at a path the device did not get from the server for that file: the path is only where the user's file stood (decision AR of 2026-11-25). Owner decision B's wait for a path a held file occupies does not apply to it, so the file is fetched and written where the server holds it. Cleared when the file's content is written or a pulled entry sets the binding's path from the server. Absent or false means the path came from the server, so stores written before the field load unchanged |
| `localOrder` | optional safe count | Local write order: a device-local number, unrelated to any server sequence, set when the device establishes that the local file at `path` holds this file's content while another live binding names the same path (it wrote or moved the content there, bound the local file it read there to this file, or recorded the user's move of the file onto the path or the user's save there as this file's edit). The value is one more than the greatest stored on any binding, so it needs no counter of its own and survives a restart with the bindings. Of two bindings naming one path that no other fact separates, the one with the greater value holds the path. It ends when the binding's path changes without such a step, when the device holds no content of the file, and with the binding. Absent: no such step happened while the path was shared, as for every binding of a store written before the field existed, and two such bindings keep the store order |
| `local` | optional `LocalId` or null | The local file that holds this file's content (section 3.11). Null: none does. Absent: in a store written before the field existed, until it is loaded |
| `deleteSeenAt` | optional `Seq` | The sequence of a pulled delete of this file that was applied while its write waited behind a torn write (FR-125): the binding stays live for the write, so nothing else records that the server's file is gone. It stands only while no later entry of the file has been applied (`appliedSeq` equals it), so a revival after the delete ends it. When the write ends without being applied and the mark stands, the binding ends as a tombstone with no local write and no request; otherwise the file waits as one never held. Cleared with the pending write, with a tombstone and when the path changes. Absent: no delete was seen, as for every binding of a store written before the field existed |
| `unproven` | optional `true` | On a tombstone only. The device's own reconcile offer committed the file at this path, and a later answer of the same reconcile showed that the file is not at the path: a rollback removed it, or the server moved it on (FR-071, FR-073). Until a pull passes `heldContentSeq`, the untouched local file there is not recorded as a new file. The first pulled entry that names the file binds that local file as it again, when the path still holds `baseHash` and neither another held file nor a queued create, and then applies; otherwise only the mark ends. A pull that passes without naming it ends the tombstone and the path is read again (seeds 347, 2991, 4032) |

A binding with `needsCurrent` set, `lastAck` null and `heldContentSeq` 0 is one the device was told to fetch and holds no content of. A startup scan records no missing item for it when its local file is absent: the fetch writes it. The original of a conflict copy whose local file became the copy and was then deleted by the user (a delete queued behind the copied operation, FR-030, FR-143) is left in this state by the copy's acknowledgement, so after a crash it is fetched as it is without one. A file whose delete came back `delete-stale` after the user saved a new file at its path is in this state too, also when another file is bound at that path (FR-045, owner decision Z of 2026-11-23). So is a file whose `delete-stale` names another path, where the device itself wrote another server file at the path the user deleted it from (`localOrder`; seed 4668). A synced file whose local bytes the user replaced by moving another file onto its path is put in this state by the commit that records that move, and a file whose create was still queued then is bound in this state by the create's acknowledgement; an acknowledged edit that was queued before leaves it so (FR-044, owner decision Q of 2026-11-23). The original of a conflict copy is in this state from the acknowledgement that moves its local file to the copy's path until its fetch writes it (FR-030, owner decision AF of 2026-11-23). A file whose fetch finds another held file's bytes at its path, when the server holds it at that same path, is put in this state too, so it waits for the path and is not downloaded again on every sync (FR-049 exception 2, owner decision Q of 2026-11-23).

### 3.3 QueueItem (D)

| Field | Type | Rule |
|---|---|---|
| `operationId` | `OperationId` | Generated once |
| `position` | `SafeCount` | Record order. A merge or conflict copy takes the position of the operation it resolves (FR-026) |
| `kind` | `create`, `edit`, `merge`, `conflict-copy`, `move`, `folder-move`, `delete`, `reconcile-offer` | FR-018 |
| `status` | See section 5.1 | |
| `target` | File reference, path or member list | May refer to an earlier queue item until that item's outcome supplies the file ID (SP-037) |
| `base` | `RevisionRef` or null | Resolved before first send (FR-026). For a recorded change, captured in the step that reads its bytes (FR-136) |
| `contentHash`, `deviceVersionHash` | `ContentHash` or null | `deviceVersionHash` is used by merges |
| `versionBase` | `RevisionRef` or null | Set on the merge or edit that takes a stale operation's place: the revision the device's version was derived from, since that operation's own `base` is the server's current revision. Every merge round merges the device version from it, and a revival edit names it as its base (FR-035, INV-11). Null means `base` is that revision |
| `derivedFromHash` | `ContentHash` or null | The content this change was made from, captured in the step that reads its bytes (FR-136). Decides whether a previous outcome may become the base (FR-026) |
| `derivedFromPath` | `VaultPath` or null | The path the user moved the file from, recorded per member for a folder move. Decides whether a previous outcome may become a move's base (FR-026). When an operation recorded before the move ends as a conflict copy, the first move's member records the copy's path instead, so it takes the copy's revision as its base (FR-030, owner decision of 2026-11-22) |
| `staleRounds` | `SafeCount` | Consecutive `stale` results. At 3, the device pushes a conflict copy (FR-035) |
| `movedOutOfSyncedSet` | boolean | Marks a delete created by a move out of the synced set (FR-045) |
| `fromQueuedOperation` | boolean | Marks a reconcile offer made from a queued operation (FR-068) |
| `foundAbsent` | optional boolean | On a queued `create` only. Set in the `device-commit` of a scan that found no local file of the create at its path (FR-119, FR-136, owner decision of 2026-11-22, made durable by decision X of 2026-11-23), or of the check of a vault delete event at its path while the selective-sync rules exclude that path, which records no delete (FR-045). The create is still sent (FR-042), and the file its acknowledgement binds is a missing item (FR-119). While it is set, a folder rename does not carry the create, a delete event at its path deletes nothing of it, and a file a later scan or vault event puts at its path is another file, recorded as its own new `create`: its edits, moves and deletes are never recorded against this create. Never cleared: any content that later appears at its path (a save, a create event, a rename onto it, or a file a scan finds) is a new file with its own `create` (decision AH, 2026-11-24). Absent or false: not found absent |
| `local` | optional `LocalId` | On a queued `create` only. The local file it was made from (section 3.11). Absent: not recorded |
| `lastPath` | optional `VaultPath` or null | On a queued `edit`, `merge` or `conflict-copy` of a file only. The path the device held the file at when its tombstone binding ended with the cursor passing a pulled delete while the item was still queued; a cold-start reconcile offers the item's content at that path (FR-068, owner decisions P and AB). The operation that takes the item's place when a stale answer is resolved keeps it (seed 1083). Absent or null: the file's binding names its path |

**Freeze rule.** `kind`, `target`, `base` and `contentHash` are written durably before first send and never change afterwards (FR-019, FR-020).

### 3.4 StagedContent (D)

| Field | Type | Rule |
|---|---|---|
| `contentHash` | `ContentHash` | Primary key |
| `bytesRef` | Opaque reference | Exact bytes frozen for a queued operation. Kept while any queue item names it (SP-009, SP-138) |

Staged bytes are durable only while a queue item names them. Bytes staged for an edit whose recording a crash discarded are not kept, and a lost store keeps nothing. The device does not keep another copy. If the user overwrites or deletes the file while the device is down, that version is gone, and the device syncs the content it finds on disk at restart (owner decision of 2026-11-22, INV-7).

### 3.5 Local item records (D)

| Entity | Fields | Created when | Cleared when |
|---|---|---|---|
| `BlockedItem` | `path`, `reason`, `fileId` or null, `operationId` or null, `contentHash` or null, `targetPath` or null | `path-collision`, `path-rejected`, `not-representable`, failed verification, or a local obstacle (FR-044, FR-049). `targetPath` is null except for a local obstacle that is a local file the device keeps at the path the server gives a file the device holds elsewhere: the item is then at that file's current local path, `targetPath` is the occupied path, and the item never stands for the local file at `path` (machine-interface section 5.5 rule 2a, owner decision of 2026-11-22) | The fix is acknowledged, or the current revision is written. For a refused path, the fix is a later delete, move or folder move of that file by this device with an acknowledging outcome; an acknowledged edit of the file is not a fix (owner decision of 2026-11-22). A refused move also ends when the file's local content becomes a conflict copy (FR-030, 2026-11-22). A refused path's items end in three more cases, each of which also ends the file's refused moves (FR-044): the user's delete of the file is answered `delete-stale` (decision AN of 2026-11-24); a pulled delete ends the file's binding, unless the file only left the synced set and keeps an exclusion record (decision AV of 2026-11-26); and a `hold-resolved` entry ends the file's missing item for a hold (decision BC of 2026-11-29). After an acknowledged fix and in these three cases the paths the items stood at are read again, so content withheld there is recorded. A `delete-held` answer to the user's delete of the file ends no item, but from then on the file's items withhold no new file's save, and their paths are read again (decision BM of 2026-11-30). A later refusal of the same file at the same path replaces the earlier item, since items are keyed by file and path; the fix still ends every refused move of the file. An item with a `targetPath` is also cleared when its file is moved or removed. Since 2026-11-24 (owner decision AG) blocked items are keyed by file and path together, so each file refused onto one path keeps its own item and ending one file's item never removes another file's |
| `HeldItem` | `path`, `contentHash`, `fileId` or null, `epoch` | `held-local` outcome (FR-074). `epoch` is the epoch the outcome was decided under, and a reconcile under any other epoch offers the file again (FR-138) | A `remove-local-copy` choice that removed the file after the server's confirmation (FR-134, FR-138), the server answering that it does not hold the content, or the content changes. In the last two cases it becomes a new local file |
| `MissingItem` | `fileId`, `path`, `holdId` or null | A bound file disappears with no vault delete event, or `delete-held` (FR-119) | The file returns, the hold is resolved, or a `download-again` choice has written the file (FR-134) |
| `LocalExclusion` | `fileId`, `path`, `kind` (`quarantine`, `placeholder`, `excluded`), optional `pulled` (`{ base, baseHash }`) | The device cannot or should not hold the file (FR-049, FR-066). `pulled` is the revision a pulled entry or a reconcile manifest named when the record was made (2026-11-22). A pulled move of a file the device holds into a folder its rules exclude records an `excluded` exclusion at the new path once the device has moved its local file there, in the commit that ends the binding. The local copy stays and is never removed; later local changes to it are not sent (owner decision H, 2026-11-22) | Conditions change, or a pulled delete of the file ends a record that has `pulled` (2026-11-22) |

**Releasing an `excluded` record (owner decision I, 2026-11-22).** When the rules no longer exclude the record's path, the record goes. What follows depends on where it came from:

- No `pulled`: the user moved the file out of the synced set and the device sent a delete marked "moved out of the synced set" (FR-045). The server deleted that file, so a local file at the path is recorded as a new file. Records written before `pulled` existed are read this way.
- With `pulled`: a pulled entry or a manifest told the device about a server file there. The record becomes a binding with `needsCurrent` set, `lastAck` null and `heldContentSeq` 0, at the record's path, with `base` and `baseHash` from `pulled` (section 3.2). The device then fetches the current revision by file ID (FR-049, FR-051). If the server says the file is deleted, nothing is written and the binding ends. If the file is at another path, it is written there. If that path is excluded, the record comes back at that path.
- A live binding of the file still exists (rule 5 kept it at an earlier revision): it is marked `needsCurrent`.

A local file at the path is never overwritten. It is recorded as the user's own new file, as rule 2a records a local file at a path a server file wants (machine-interface section 5.5). The server's answer then decides it: `already-present` binds it to that server file, and `conflict-copy` keeps it as a copy while the server's file is fetched to the path. A record made when a pulled move takes a held file out of the synced set (owner decision H) records the held revision in `pulled`, so the same rule brings that file back. The same record is made when the user deletes the local copy of a bound file at a path the rules exclude: no delete is created (FR-045), the binding ends, and the record names the revision held, so the file is fetched again when the rules include the path, and a file the user saved there meanwhile is the user's own new file (2026-11-23). A file with a queued operation stays bound instead (FR-042). A user's rename of the excluded folder moves no file of a record with `pulled`, so that record stays where it is. Quarantine and placeholder records are not released by a rule change.

### 3.6 VaultIntent (D)

| Field | Type | Rule |
|---|---|---|
| `intentId` | `SafeCount` | Applied in order. An `awaitingCopy` or `waiting` intent is skipped and never blocks a later intent |
| `action` | `write`, `move`, `remove`, `remove-held`, `group-move` | A `group-move` holds every member of one journal entry as ordered steps, and records the next step. A `remove-held` intent is never resumed after a restart: if the file is still there it stays held, and if it is gone the held item is cleared, because the confirmation may no longer stand (FR-138) |
| `started` | boolean | Durably set in a `device-commit` before the first write |
| `awaitingCopy` | boolean | The intent waits for a conflict copy of unexpected content to be acknowledged |
| `waiting` | boolean | A `group-move` holding deferred members until their obstacles clear |
| `steps` | Ordered list of `{ fileId, fromPath, toPath, temporaryPath, expectedSource, expectedTarget, memberIndex, state }`, or null | Required for a `group-move` and null otherwise. `temporaryPath` is null unless the member moves through a temporary path. `memberIndex` is the member's index in its journal entry, so a retried `waiting` group names temporary paths from the sequence and that index. `state` is `pending`, `at-temporary`, `done`, `deferred` or `discard`; a `discard` step removes the member's temporary copy and changes nothing in the vault (machine-interface section 5.5). Written in the same `device-commit` as the intent. A later commit that changes some of them names only those (`keepSteps`, `putSteps`): a store keeps each step as a record of its own |
| `nextStep` | `SafeCount` | Index of the next step of a `group-move`, durably advanced after each step is applied, so a crash resumes from the recorded step. A move step (a `move`, the arrival of a `write` at a new path, or the step a `group-move` resumes at) found `started` at restart whose source holds other content than `expectedSource` had landed when its target, expected absent, holds exactly the bytes it puts there: it is finished, and what stands at its source is a file of its own (seed 1739) |
| `fileId` | `FileId`, null, or absent | The file whose step this is. The device finds an intent by it and never by what stands at `path`; the path may only say that the step is no longer the file's. Null for a `group-move`, whose steps name their files, and for a step of no file. Absent in a store written before the field existed: at load, before anything else runs, one `device-commit` gives each such intent its file, found by its path as before, or, for an `awaitingCopy` write whose file the user moved away, by the pending values the file carries or the one queued conflict copy it can be waiting for. Such a write with no file ends there (seeds 3979, 5899) |
| `path`, `toPath`, `contentHash` | | |
| `expectedSource`, `expectedTarget` | `ContentHash` or `absent` | Both are required. No intent skips a check (FR-050, FR-071) |

Before applying, if the file already holds the intent's end state, the intent succeeds with no change. A move whose target already holds the source's exact content completes by removing the source.

If a `write` intent found `started` at restart finds content that matches neither `expectedSource` nor the end state, the device MUST NOT record that content as an edit or create, and MUST leave it at the path. It stages those bytes and, in one `device-commit`, queues a conflict-copy operation and sets `awaitingCopy` (FR-125). The operation's base is the binding's `base` or, for a file with no earlier binding, `pending.base`. Two exceptions queue no conflict copy and do not resume the intent: (a) another live binding holds the path by a user move the device recorded after the write began (it is held, has no pending values, has no delete as its newest queued operation, and carries a `localOrder`); (b) a live create queued at the path carries exactly those bytes as its newest content. In both, one `device-commit` removes the intent and marks the binding `needsCurrent` with its pending values dropped, so the file waits for a pull; if `deleteSeenAt` stands, the binding ends as a tombstone instead (section 3.2). The bytes stay at the path. An `awaitingCopy` intent counts as an unacknowledged edit under rule 3 of section 5.5 and is not resumed. When the conflict copy is acknowledged, the device confirms that the path still holds the staged bytes and finishes the intent from the staged, verified content. If the path holds other content by then, this rule applies again to that content. During a cold-start reconcile, the device instead offers those bytes under FR-071 and sends no conflict-copy operation. Staged content is kept while any queue item or intent names it. The `device-commit` that records a cold-start ID removes every `awaitingCopy` and `waiting` intent and drops their pending values. Local files stay as they are, and the reconcile offers their content under FR-066 and FR-068. When rule 3 of section 5.5 carries a file with an `awaitingCopy` intent along a move, the same `device-commit` updates that intent's `path` and its pending path. When the user renames the content such a write left at its path, alone or with its folder, and the device never held the file, the rename moves no file of the server's: one `device-commit` removes the intent and drops the binding's pending values, so the file waits as one never held (with `deleteSeenAt` standing, its binding ends as a tombstone), the queued conflict copy stays, and the renamed content is a new file where the user put it (seeds 2469, 2483). The wait ends in the same way when a delete event's check finds the content gone, which queues no delete of the server's file, and when the user renames another file onto the path (owner decision BP of 2026-11-30). When the rules exclude the path by the restart, or by the time the copy is acknowledged, nothing of such a file is copied or written there, and it waits as one never held (decision I). A folder-move entry that names the waiting file as a member waits behind the write as a single file's entry does: the write and its pending values stand, and the file is fetched once the write has finished (seed 3832).

In every other case except a `group-move`, a failed expectation stops the intent, the differing content is recorded as an edit or create, and the binding is marked `needsCurrent`. A `move` or `group-move` member whose source is absent follows FR-144 instead.

An intent is written in one `device-commit` together with the binding's `pending` values. The binding's `base` and `baseHash` do not change in that step. After the intent is applied, a second `device-commit` moves the pending values into the binding and removes the intent. If the intent stops on a failed expectation, the pending values are dropped, and the differing content is recorded as an edit whose base is the binding's unchanged `base`. Applying an intent twice has the same result as applying it once.

### 3.7 ColdStartProgress (D)

| Field | Type | Rule |
|---|---|---|
| `coldStartId` | `ColdStartId` | Durably recorded before begin is sent (FR-062) |
| `beganUnder` | `EpochId` or null | A response carrying another epoch restarts the reconcile (FR-075) |
| `lineage` | `SignedLineage` or null | |
| `snapshot` | `JournalPosition` or null | Cursor saved at the end (FR-072) |
| `seen` | `JournalPosition` or null | Highest position received during the reconcile, durably raised before any local file changes because of it. Becomes the device's seen position at the finish step (FR-013, FR-072) |
| `manifestPage` | Opaque page token or null | Lets the device continue after an interruption (SP-149) |
| `decidedOffers` | Map of path and hash to outcome | Keeps a resumed reconcile from repeating decided offers (FR-073, SC-006). For an offer answered `conflict-copy`, or `already-present` naming a copy, the entry also keeps `copy` (`file`, `path`, `revision`), `copySeq` (the answer's position, null if none) and `through` (that position, else the response's seen position); the finish step carries them into `DeviceSyncState.offeredCopies`. They are kept in the order they were made. A commit names only the new ones (`keepDecided`): a store keeps each as a record of its own |
| `frozenOffers` | Queue item contents to offer | Built from the queue when the reconcile starts (FR-068). A queued merge contributes both `deviceVersionHash` and `contentHash` |

### 3.8 ReplyTimer (one record, V)

Added 2026-11-22 for FR-145. It lives in machine state only. After a restart nothing is outstanding and the back-off starts again, so nothing here needs to survive a crash.

| Field | Type | Rule |
|---|---|---|
| `guards` | `{ request, counter, effectId }`, `{ transfer, effectId }`, `{ capabilities, effectId }` or null | What the running timer guards. `effectId` is the `send`, `transfer` or `send-capabilities` that started it; an expiry naming another effect changes nothing. Cleared by the matching response or the transfer's result, never by a response that does not match |
| `expiries` | count | Consecutive expiries with no valid response in between. The retry wait is 30,000 ms doubled for each expiry after the first, up to 300,000 ms. A valid response sets it to 0 |

### 3.9 ServerCapabilities (one record, V)

Added for FR-094 (capabilities wiring). It lives in machine state only, and only a device that supports more than one protocol version uses it. After a restart the device asks again, so the version it chose need not survive a crash.

| Field | Type | Rule |
|---|---|---|
| `serverCapabilities` | absent, `asking`, `answered` with the `CapabilitiesResponse`, or `known` | Absent until the device asks, and again after the request is lost (`connection-lost` or a `reply` timer expiry). `asking` from the `send-capabilities` until the answer: no sequenced request leaves meanwhile. `answered` until the lane is idle, then `known`, with `protocolVersion` set to the highest version both sides support, or the device stopped when they share none |

### 3.10 Selective-sync rules marker (one record, V)

Added 2026-11-23 for FR-045 (seed 129). It lives in machine state only, beside the waiting vault events, which are volatile too.

| Field | Type | Rule |
|---|---|---|
| `stale` | boolean | Set by `selective-sync-changed`. The rules are read again when the device is idle, and the read clears it |
| `receivedBefore` | the waiting vault events, by identity | While `stale`: the events the device had received when the rules changed. They are recorded under the rules the device holds, in order. Before any other event is recorded the rules are read again. A second change before that read keeps the first change's list, so events between the two changes are recorded under the newest rules. A save whose path the user saved again since the change, with no other event there in between, holds the later save's bytes by now: the rules are read ahead for it (`ahead`), and when they exclude the path it waits and is recorded with that later save (user-choices seed 26). A save the device records after a later rename (FR-136) is still that save: the event put back for it counts as received before the change when the save did. Any other event the device itself puts in the list, such as a file a scan found, tells of the vault as it is now and counts as received after the change; the events behind it are then recorded under the new rules too. A waiting rename keeps the one decision that depends on when it was made: whether its target was in the synced set under the rules held when they changed. It is marked at the change and recorded as a move inside the synced set, a move out of it, or a rename inside an excluded folder (decision BE) accordingly; a rename received after a change not yet read is marked only as a move inside (seeds 2793, 1413, 1310). An event a pulled write rewrote, and the create such a rewrite made of a rename or left for a file a folder rename took along, is still the event it was made from; one the rewrite dropped leaves the list A waiting delete of the user's keeps the same at the first change: one at a path the held rules sync is the delete of a synced file, recorded as one under any rules (user-choices seed 869) |
| `ahead` | absent, or the rules read during a reconcile | While `stale`, in a cold-start reconcile: the rules are read before its next step, and again after another change. The reconcile writes and offers nothing in a folder they exclude (FR-066). Everything else, the waiting events too, keeps the rules the device holds until they are read after the reconcile, which ends this record (user-choices seed 8) |

After a crash all are gone with the event list. The restart reads the rules before any other work, and its scan records what it finds on disk under those rules. A scan creates no delete and no move (FR-045, FR-119), so nothing the user did is lost: a move made while the rules were changing may arrive as a missing file and a new file, as for any change made while the device was down (owner decision F, 2026-11-22). A change of rules itself never creates a delete or move (SP-039).

### 3.11 Seen map and stamps (one record, V)

Added 2026-11-30. Every device keeps it. It lives in machine state; only the local IDs the rows name are durable. An observer the configuration names (`DeviceConfig.identity`) is told what it says beside each decision; it decides nothing.

A `LocalId` is a device's own number for one local file, over its renames and saves until it is deleted or replaced. It has no order and no meaning and never leaves the device. A new one is greater than every one in a row and every one given out since the start, so no counter is stored.

| Field | Type | Rule |
|---|---|---|
| `at`, `where` | Map of path to `LocalId`, and back | What stands at each path once every vault event received and every step of the device's own is counted. Built from the rows at start, corrected by a scan's and a reconcile's listing |
| `n` | event number | Each vault event gets the next as it arrives, and with it a stamp: the local file it is about (`local`), the members of a folder rename (`folder`), the echo of the device's own removal or move (`own`), nothing known (`none`), not known until a step's result is in or an earlier rename is decided (`pending`), or a rename that may be the late echo of an own move (`echo-or`). A stamp is never changed; the last two are filled in once |
| `open` | list | The step in flight and the renames not yet decided, with the events that wait for them, in order |
| `limbo` | Map of path to `LocalId` | A file that had left a path unseen before a step of the device's own filled it: the next delete or rename there is its, while the step's file stands there |
| `left`, `again` | Map of path, map of `LocalId` | The waiting deletes a save at their path may resume, and which file was saved over which (FR-130) |
| `removals`, `doubted`, `moves`, `writes`, `suspect`, `came`, `wrote` | lists and maps | What tells an echo of the device's own steps from the user's events |
| `merged` | Map of `LocalId` to `LocalId` | A file found to be another one saved again |
| `rulesVersion` | count | How often the rules read differed from those before. Every stamp carries it, or `unread` while the rules changed and were not read again |

Where several rows name one path at start, the map has the file the device takes to stand there (rule 2a and the rows' own rules): the others left it, as a create a reconcile froze once its file was replaced, or a file whose delete was answered as stale (seeds 2760, 2820).

A row's `local` moves in one place, as its commit leaves: a file that comes to be held takes the ID of the row that held the local file before (an acknowledged create's, the original's for an adopted conflict copy, a frozen create's for the file its offer binds), else the one the map had at its path when its bytes were read, else a new one. A file called missing holds no local file, so a row made from the bytes of one it names takes the ID, and the missing file's `local` is null from then on (seed 5839).

**Deletes.** A user's delete event is the delete of the file its stamp names, and of no other, whatever is bound at the path when it is recorded (FR-045; seeds 4812, 260). It is real when that file stands nowhere in the map and the disk agrees: nothing is at the path, or another file stands there by the map. A file saved again at the path that still stands there is the same file (FR-130, decision BH). One a row already names, as a reconcile recorded it while the event waited, is another file (seed 5813). A stamp that names no file, or one no row names, queues no delete; with a stamp that names none and nothing at the path, a file the rows have there which the map knows nowhere is found gone (FR-119). A delete kept for an open step (FR-144) keeps its stamp, one for each of the user's deletes, and a step that finds its file gone takes the delete whose stamp names that file. The map does not say, and the rows decide as before it, for an event received between a start and the first listing; for a file known only by what may be a late echo, the deleted one or the one standing at the path; where a step or a rename at the path is undecided, the map holds nothing at a path where the disk has a file, or the bytes are not those the device wrote there last; and for a file the rows call missing or absent (FR-119, FR-074).

**Renames a reconcile drops.** When a waiting rename is dropped because it brought bytes that were offered or downloaded over (decisions J and AK), the file bound at its source is the one it moved when its stamp names that file, whatever rename before it brought another there (seed 2462).

---

## 4. Relationships

```text
Vault 1---* File 1---* Revision *---1 JournalEntry
Vault 1---* JournalEntry 1---1 PositionRecord (record outlives a compacted entry)
JournalEntry 0..1---0..1 OperationRecord (an entry from a disk finding or an owner action has none, 2.8)
Vault 1---* DeviceRecord 1---* LineageRecord
Vault 1---* DiskFindingRecord
File 0..1---* File (conflictCopyOf)
Device: DeviceSyncState 1---* Binding, QueueItem, local item records, VaultIntent
QueueItem *---0..1 StagedContent
```

---

## 5. State transitions

### 5.1 QueueItem

```text
recorded --> frozen --> sent --+--> cleared        (acknowledging or final outcome, one atomic step)
              ^                +--> blocked        (path-collision, path-rejected, not-representable)
              |                +--> resolving      (stale or merge-rejected: a merge or conflict copy takes its place)
              |                +--> deferred       (content-missing, retry-later)
              |                +--> reconciling    (base-unknown, operation-id-reused, or a cold-start rejection)
              +--- deferred <--+
recorded, frozen, sent, deferred --> reconciling
reconciling --> offered --> cleared (edit-like items) | discarded (deletes and moves are never sent)
```

- A timeout, a closed connection, a request-level rejection, a hint or a pull entry never moves an item out of `sent` (FR-042). A reply-timer expiry is a timeout (FR-145).
- `blocked` items stay in the store until the refusal ends, by an acknowledged later fix or in one of the other ways section 3.5 lists (FR-044), or until FR-143 clears a rejected create whose file the user has deleted. They count in the blocked count and not in the queue length (FR-104).
- After a restart every `sent` item is still treated as possibly sent and is retried first (FR-043).

### 5.2 Device phase

```text
booting --> running --> cold-start --> running
booting --> cold-start           (no state, lost state, or a mismatched storeStamp)
running --> stopped              (version-unsupported, not-authorized, superseded-lineage, envelope-unsupported, cold-start-violation)
running --> waiting --> running  (device-suspended, sync-unavailable)
```

Files and queue are kept in every phase. `stopped` ends only by user action, such as updating or pairing again.

### 5.3 Cold-start reconcile

```text
begin --> manifest --> bind --> offer --> download --> finish (one atomic step) --> pull
Any step: a response under another epoch --> begin again, keeping every local file
Any step: a crash --> resume from ColdStartProgress
```

### 5.4 File

```text
(new) --create or offer--> live
live --edit, merge, move, restore, server-disk--> live
live --delete (Table D row 5, or an accepted hold)--> deleted
deleted --edit (revived) or restore--> live
```

A delete revision stays in history and remains restorable (FR-034).

### 5.5 DeleteHold

```text
pending --Accept, rows 1 to 3 of Table D still clear--> accepted (delete revision committed)
pending --Accept, delete has gone stale--> accepted-stale (conflict note with holdId)
pending --Accept, Table D row 1 or 2 applies--> accepted-stale (no delete revision, conflict note with holdId)
pending --Restore--> restored (hold-resolved entry)
pending --Decide later--> pending (never times out)
```

### 5.6 Server lifecycle

```text
starting --> load state --> storage check --> (new epoch if behind or the secret was replaced) --> finish pending plain files
         --> advance nextSeq by a gap in each vault (flushed) --> disk check --> serving
starting --hold reported--> held (no plain-file write)
serving --cursor-outside-history or storage report--> held
held (restore-suspected) --owner confirms restore--> new epoch, journal accepted, tokens suspended until the device list is confirmed --> startup steps 2 to 5 --> serving
held (any other reason except sequence-exhausted) --owner adopts the volume, or the recovery finishes--> startup steps 2 to 5 (a new epoch if the journal is behind) --> serving
held (sequence-exhausted) --owner recovery owned by server-storage-and-retention--> startup steps 2 to 5 --> serving
any state --crash--> starting
```

A sync hold is restored from `ServerMeta` during `load state`, so a restart cannot end it (SP-164). Step 2 runs again on every path to `serving` (FR-131). After a confirmed restore it reports `ok`, because the journal was already accepted, so no second epoch is assigned. A durable `wrong-volume` hold that `startup-check` no longer reports, because the adoption was recorded before a crash, is cleared in a `commit` before steps 3 to 5 run.

### 5.6a Whole-vault restore and undo

```text
requested --one commit: job and undo point--> running --every file decided--> finished
running --crash--> running (resumes from the job record)
finished --owner undoes--> undo job running --> finished
undo point --owner deletes, no unfinished job names it--> removed (protection ends, no journal entry)
```

### 5.7 UploadSession

```text
open --chunk verified--> open
open --all chunks and assembled hash verified--> complete
open --7 days since last chunk--> expired (reported to the device, edit stays queued)
open or complete --epoch changes--> invalid (epoch-mismatch)
```

---

## 6. Atomic steps

Each row is one flushed transaction on the server, or one `device-commit` on the device. A crash leaves either all of it or none of it.

| Step | Contents | Requirement |
|---|---|---|
| Accept request | Nonce counter, request digest, declared cursor, report, contact time | FR-015, FR-059, FR-061 |
| Commit operation | `expect` check, journal entry, position record, revisions, file update, operation record, pending plain change, `nextSeq`, `head`, `headCheck`, `entryCount`. The same for a web UI or API change (2.8) | FR-022, FR-027, FR-038, FR-124 |
| Record outcome only | Operation record for an outcome with no entry, from a device or a web UI or API change. A `matched-history` outcome also records the retention pin for that content | FR-022, FR-038, FR-069 |
| Start restore | Restore job, undo point and its retention protection | FR-127, FR-129 |
| Restore or undo one file | The file's revisions and entries, if any, its `listed` entry and `nextFile` | FR-126, FR-128 |
| Undo replaces other content | Conflict-copy file, its revision and entry, the undo revision and its entry | FR-128 |
| Delete undo point | Undo point removed, protection released, no journal entry | FR-129 |
| Delete held | `DeleteHold` record and operation record | FR-022, FR-037 |
| Owner accepts | Hold state, delete revision or conflict note, entry, position record. No operation record (2.8) | FR-037 |
| Owner restores | Hold state, hold-resolved entry, position record. No operation record (2.8) | FR-037 |
| `merged` outcome | Device-version revision, merged revision, entry, operation record | FR-029 |
| Conflict note | `delete-stale` outcome record and its conflict-note entry | FR-036 |
| Issue lineage | Lineage record, superseded lineage, cleared counter and cursor, cold-start record | FR-062 |
| Change epoch | Epoch record, current epoch, suspension, `evidenceAcceptPending` after a detected or confirmed restore, hold cleared, evidence epochs recorded as earlier | FR-077, FR-083, FR-116 |
| Record disk findings | Every `DiskFindingRecord` of one batch, held or flagged, any open record that has ended set to `resolved`, and the pending plain change that puts a restored old copy back | FR-132, FR-139, FR-140 |
| Use the disk version | The finding's revision and entry, any conflict copy, the hash added to `preservedDiskHashes` on the path's unapplied plain changes, and the record set to `applied`. No operation record, as for any disk finding the watcher or startup commits (2.8) | FR-137, FR-139 |
| Confirm held content | The retention pin for the confirmed content | FR-069, FR-138 |
| Start | One `commit` per vault, holding that vault's new `nextSeq` | FR-115 |
| Device: acknowledge | Binding update, queue item removal, `seen` raised to the response's `seen`, intent for any path change | FR-041, FR-079 |
| Device: send | New counter and `outstanding` | FR-014, FR-058 |
| Device: finish reconcile | Epoch, lineage, cursor, seen position, all bindings, `firstPullPending` | FR-072, FR-120 |
| Device: page received | `seen` raised to the page's `head`, committed before any entry of that page is applied | FR-013, FR-079 |
| Device: record entry | Intent and the binding's `pending` values | FR-052 |
| Device: entry applied | Pending values moved into the binding, intent removed | FR-041, FR-052 |
| Device: page end | Cursor | FR-049 |
