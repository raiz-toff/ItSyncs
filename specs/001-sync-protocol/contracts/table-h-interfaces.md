# Contract: Table H Interfaces

Every row of the spec's Table H is a named interface here. Later features implement these interfaces. This feature ships a double for each, plus **conformance tests** that any real implementation must also pass.

**Calling convention.** Methods may return a value or a promise (`MaybePromise<T>`). The kernel's doubles always return plain values, and the kernel fails a run if one returns a promise, which keeps simulation synchronous. Real drivers await the result.

**Doubles in random runs.** Scenario tests use the scripted doubles named below. Random simulation runs use the model doubles listed in [simulation-kernel.md](./simulation-kernel.md#random-workload).

**Where they live.** Interfaces used by the device or by both sides are in `@obsidockd/protocol` (MIT). Server-only interfaces are in `@obsidockd/server-core` (AGPL-3.0-only).

| Table H row | Interface | Package | Owner | Double |
|---|---|---|---|---|
| Path check and canonical key | `PathPolicy` | `protocol` | `path-canonicalization` | `ScriptedPathPolicy` |
| Conflict-copy path | `ConflictCopyPathPolicy` | `protocol` | `merge-policy` | `RevisionSuffixCopyPath` |
| Merge and validate | `MergePolicy` | `protocol` | `merge-policy` | `ScriptedMergePolicy` |
| Delete guard and hold resolution | `DeleteGuardPort` | `server-core` | `delete-safety` | `ScriptedDeleteGuard` |
| Held-item choices, recycle bin | `HeldItemChoices` | `protocol` | `delete-safety` | `RecordingHeldItemChoices` |
| Retention floor and content availability | `RetentionPort` | `server-core` | `server-storage-and-retention` | `ScriptedRetention` |
| Durable storage steps and disk checks | `ServerStore` | `server-core` | `server-storage-and-retention` | `InMemoryServerStore` |
| Restore evidence, volume checks, `rebuild-journal` | `RestoreEvidencePort` | `server-core` | `server-storage-and-retention` | `ScriptedRestoreEvidence` |
| Whole-vault restore undo point | `ServerStore`, `RetentionPort`, `DeviceStateView` for owner listings | `server-core` | `server-storage-and-retention` (storage and protection), `web-ui-foundation` (owner screens) | `InMemoryServerStore`, `ScriptedRetention` |
| Authentication secret | `CryptoPort` | `protocol` | `server-storage-and-retention` | `FixedSecretCrypto` |
| Authentication, vault authorisation, suspension | `AuthPort` | `server-core` | `device-pairing-and-auth` | `AcceptAllAuth` |
| Token binding on the device | `DeviceIdentityPort` | `protocol` | `device-pairing-and-auth` | `InMemoryDeviceIdentity` |
| Local detection, intent log, echo suppression, hashing | `DeviceStore`, `LocalVault`, `ContentHasher` | `protocol` | `obsidian-plugin-client` | `InMemoryDeviceStore`, `LocalVaultDouble`, `Sha256ContentHasher` |
| Quarantine, placeholders, status display | `DeviceCapabilities`, `DeviceCapabilitiesSource`, `StatusSink` | `protocol` | `obsidian-plugin-client` | `ScriptedDeviceCapabilities`, `RecordingStatusSink` |
| Device dashboard and owner alerts | `AlertSink`, `DeviceStateView` | `server-core` | `web-ui-foundation` | `RecordingAlertSink` |
| Fuzzer and full fault matrix | Kernel extension points | `sim-kernel` | `simulation-harness` | Not applicable |

## 1. PathPolicy

```ts
export interface PathPolicy {
  check(path: VaultPath): { ok: true } | { ok: false; reason: string };  // includes vault-escape rejection
  canonicalKey(path: VaultPath): CanonicalKey;
  sameKey(a: VaultPath, b: VaultPath): boolean;
  isAncestor(ancestor: VaultPath, descendant: VaultPath): boolean;
  inSyncedSet(path: VaultPath): boolean;
}
```

**Conformance.** Every method is pure and deterministic. `sameKey(a, b)` equals `canonicalKey(a) === canonicalKey(b)`. `isAncestor(a, b)` is true exactly when `a` has the canonical key of a folder above `b`, one of its parts before a `/`, so it is false for equal paths and is transitive. A path that escapes the vault is always rejected. The kit takes a vector file. A real implementation must use the shared golden vectors owned by `path-canonicalization`, which give the same `canonicalKey` on every supported runtime and cover NFC input, NFD input and case folding. The double uses an ASCII-only vector set, because it lower-cases ASCII alone.

**Double.** Lower-cases ASCII letters only, so results never depend on the ICU library, and rejects a scripted set of paths and anything containing `..`.

## 2. ConflictCopyPathPolicy

```ts
export interface ConflictCopyPathPolicy {
  candidate(original: VaultPath, copyRevision: RevisionId, attempt: number): VaultPath;
}
```

The server asks for attempts 0 to 15, reads whether each candidate is free in one read, and uses the first free one. A candidate is **free** when no live file has its canonical key and no live file's path is an ancestor or descendant of it.

| Attempts | Where the candidate is |
|--------|--------------------------------------------------------------------------------------------|
| 0 to 7 | The original file's directory |
| 8 to 14 | Successive ancestor directories, nearest first, staying at the vault root once it is reached |
| 15 | The vault root |

If no candidate is free, a device operation receives `retry-later` with reason `copy-path-exhausted`, the owner is alerted, and nothing is committed or dropped (FR-133).

**Conformance.** Deterministic for the same arguments, uses no clock, and different attempts give different paths. Every candidate passes `PathPolicy.check`, is inside the synced set, and follows the table above. With a live file occupying the original's directory path, a candidate from attempt 8 onward is free.

**Double.** Inserts the revision ID, and the attempt number when above 0, before the file extension, in the directory the table gives. A scripted mode reports every candidate as occupied, for the exhausted case.

## 3. MergePolicy (replaceable)

```ts
export interface MergeInput {
  path: VaultPath;
  base: Uint8Array;
  device: Uint8Array;
  server: Uint8Array;
}

export type MergeResult =
 | { kind: "merged"; content: Uint8Array }
 | { kind: "conflict"; reason: string };
export type ValidationResult = { kind: "accepted" } | { kind: "rejected"; reason: string };

export interface MergePolicy {
  readonly id: string;
  mergeability(path: VaultPath): "mergeable" | "opaque";
  merge(input: MergeInput): MaybePromise<MergeResult>;
  validate(input: { path: VaultPath; content: Uint8Array }): MaybePromise<ValidationResult>;
}
```

| Call | Where it runs | Requirement |
|---|---|---|
| `merge` | Device only | FR-035 |
| `validate` | Device, then again on the server | FR-029, FR-035 |
| `mergeability` | Server, for Table M row 3 | FR-029 |

**Conformance.**

1. `merge` and `validate` are deterministic and do not touch a clock, the network or the vault.
2. `merge` for an `opaque` path returns `conflict`.
3. If `merge` returns `merged`, then `validate` accepts that content.
4. Failure to merge is a `conflict` result. An exception counts as `conflict`, and the caller then pushes a conflict copy (FR-035).

**Replaceability.** The cores depend only on this interface. Replacing the merge engine needs no change to either core, because the server's validation decides what commits.

**Double.** Returns scripted results per scenario, keyed by path and content hashes.

## 4. DeleteGuardPort

```ts
export interface DeleteRequest {
  vault: VaultId;
  device: DeviceId | "server";
  file: FileId;
  base: RevisionId;
  operationId: OperationId;
  movedOutOfSyncedSet: boolean;
}
export interface DiskChangeBatch {
  vault: VaultId;
  batchId: string;
  edited: number;
  created: number;
}
export interface DeleteGuardPort {
  consult(
    request: DeleteRequest,
  ): MaybePromise<{ kind: "apply" } | { kind: "hold"; holdId: HoldId }>;
  consultDiskChanges(batch: DiskChangeBatch): MaybePromise<{ kind: "apply" } | { kind: "hold" }>; // FR-132
}
```

Owner decisions arrive as `owner-action` inputs. A folder move never calls this interface (FR-033, SP-103). `delete-safety` owns the threshold behind `consultDiskChanges`, and this feature defines no number.

**Conformance.** `consult` is idempotent per `operationId`, and `consultDiskChanges` per `batchId`, which is the SHA-256 of the batch's sorted finding IDs: a repeat returns the same answer and counts once, so a crash and rescan never counts the same changes twice. Counts and hold answers survive `crashAndReopen`. A `hold` answer stays valid until the owner decides. Re-pairing never resets a count.

**Double.** `ScriptedDeleteGuard` returns the scripted answer per operation and per batch, and answers `apply` to a batch with no script.

## 5. HeldItemChoices

```ts
export interface HeldItemChoices {
  requestChoice(item: HeldItem | MissingItem): void;
  requestBulkChoice(items: readonly HeldItem[]): void;  // one action covering all held items (FR-118)
}
```

The core asks through the `request-held-choice` effect, and the user's answer returns as a `user-choice` input with one of these values. Their effects are in [machine-interface.md](./machine-interface.md#57-held-item-and-missing-item-choices). No choice ever sends a delete or move to the server (FR-118, FR-134).

```ts
export type HeldItemChoice = "keep" | "remove-local-copy";
export type MissingItemChoice = "keep" | "download-again";
```

**Conformance.** Each request is delivered exactly once and in order. A bulk request covers exactly the items it names. `keep` is always offered, and `download-again` is not offered while the item's hold is unresolved. Asking never changes a held or missing item, which changes only when a `user-choice` input arrives.

**Double.** `RecordingHeldItemChoices`.

## 6. RetentionPort

```ts
export interface RetentionPort {
  floor(vault: VaultId): MaybePromise<Seq>;
  contentHeld(vault: VaultId, hash: ContentHash): MaybePromise<boolean>;
  runMaintenance(vault: VaultId): MaybePromise<void>;   // the run-retention effect
}
```

A `matched-history` outcome records its retention pin in the same `commit` as the operation record (FR-069).

**Conformance.** Pinned content stays held for at least one further retention window. Every revision an undo point needs stays readable until the owner deletes that undo point, with no automatic expiry, and reaching a quota never removes it (FR-129). The floor never decreases within an epoch. Retention never removes a current revision, a conflict copy, a delete awaiting the owner, or a base revision that a device at or above the floor may name (Table H, Principle I). The port has no method to create a pin or an undo-point protection, because both are written by a store `commit`, so the kit sets them up through the harness hook `protect` in section 13.

## 7. ServerStore

```ts
export interface ServerStore {
  loadBoot(): MaybePromise<BootFacts>;
  readRequestFacts(query: RequestFactsQuery): MaybePromise<RequestFacts>;
  readOpFacts(query: OpFactsQuery): MaybePromise<OpFacts>;
  readPage(query: PageQuery): MaybePromise<PageFacts>;
  readManifest(query: ManifestQuery): MaybePromise<ManifestFacts>;
  readStateAt(query: StateAtQuery): MaybePromise<StateAtPage>;
  readDeviceStates(vault: VaultId): MaybePromise<DeviceStateFacts[]>;

  storeContent(command: StoreContent): MaybePromise<void>;
  commit(
    transaction: CommitTransaction,
  ): MaybePromise<CommitReceipt | "precondition-failed" | "content-gone">;
  applyPlainFile(command: PlainFileStep): MaybePromise<PlainFileResult>;
  readPending(vault: VaultId): MaybePromise<readonly PlainFileStep[]>;
  scanDisk(vault: VaultId): MaybePromise<readonly DiskFinding[]>;

  openUpload(command: OpenUpload): MaybePromise<UploadStatus>;
  putChunk(command: PutChunk): MaybePromise<ChunkResult>;
  readContent(query: ContentRange): MaybePromise<Uint8Array>;
}

export type PlainFileResult =
 | { kind: "applied" }
 | { kind: "waiting" }
 | { kind: "failed"; cause: "io" | "disk-changed" };

export type DiskFinding =
 | { category: "genuine-edit"; path: VaultPath; file: FileId; hash: ContentHash; size: number }
 | { category: "new-file"; path: VaultPath; hash: ContentHash; size: number }
 | {
      category: "restored-old-copy";
  path: VaultPath;
      file: FileId;
      hash: ContentHash;
      matches: RevisionId;
}
 | { category: "emptied"; path: VaultPath; file: FileId }
 | { category: "missing"; path: VaultPath; file: FileId }
 | { category: "unreadable"; path: VaultPath; file: FileId | null }
 | { category: "symlink"; path: VaultPath }
 | { category: "canonical-collision"; path: VaultPath; otherPath: VaultPath };
```

The categories are those of the constitution's Storage and Recovery Rules. Only `genuine-edit` and `new-file` can create a revision on their own (FR-132). A file at a path no live file of the journal is written to, holding content a revision held at that very path before its file was deleted or moved from it, is a `restored-old-copy` of that file. `StoreContent` can also name a finding's path as its source, and the store verifies those bytes against the finding's hash before it retains them (FR-139, FR-140). `CommitTransaction` can name a path and hash in `preserveDisk`, which adds the hash to `preservedDiskHashes` on every unapplied plain-file change for that path (FR-137).

**Conformance.**

| # | Rule | Requirement |
|---|---|---|
| 1 | `commit` is all or nothing, and resolves only after flushing to stable storage | FR-022, FR-027, FR-039 |
| 2 | `storeContent` resolves only after the content is flushed and verified | FR-027 |
| 3 | `readPage` returns only flushed entries, in sequence order | FR-009 |
| 4 | `Seq` and `Counter` round-trip exactly, including above 2^53 | Plan, numbers |
| 5 | A position record survives compaction of its entry | FR-010 |
| 6 | `applyPlainFile` uses atomic rename and reports `applied` only after the file and directory are flushed | Storage and Recovery Rules |
| 7 | Applying a pending step overwrites a file changed since the last applied revision only when the disk holds exactly one of the step's `preservedDiskHashes`. When the path is absent and has an open `missing` finding, the step writes or removes the file. Otherwise it leaves the file untouched and returns `failed` with cause `disk-changed` | Storage and Recovery Rules, FR-135, FR-137, FR-141 |
| 8 | Applying the same plain-file change twice has the same effect as once | FR-027 |
| 9 | Compaction removes only a content-only edit entry superseded by a later entry for the same file | FR-012 |
| 10 | Content is scoped to one vault, so another vault's content never satisfies an operation | FR-100 |
| 11 | `commit` with a failed `expect` changes nothing and returns `precondition-failed` | FR-007, FR-037, FR-124 |
| 12 | `putChunk` reports a chunk as received only after its bytes and session record are flushed. An upload is `complete` only after the assembled content is verified and flushed | FR-096, FR-097 |
| 13 | `commit` confirms inside the transaction that every referenced content hash is durably held and protects it from retention. Otherwise it commits nothing and returns `content-gone`, which the machine reports as `content-missing` to a device, and which a restore or undo job records by listing the file. A disk finding record that carries `unavailableReason` references no content, so marking a finding unavailable because its content is gone still commits (decision of 2026-11-22, FR-139) | FR-027, FR-100, FR-126, FR-139 |
| 14 | `readManifest` returns exactly the files live at the page token's snapshot position, across all pages, however many commits land between pages. If the snapshot can no longer be served, it reports `snapshot-expired` and the device restarts the reconcile | FR-075, FR-121 |
| 15 | A swap, a chain, or a move where a source is an ancestor or descendant of a target ends with every file at its target holding its own content, including after a crash at any step | SP-104, Storage and Recovery Rules |
| 16 | A step is not applied while an earlier pending change touching either of its paths is unapplied | Storage and Recovery Rules |
| 17 | After `commit` resolves, `crashAndReopen` returns the transaction. Before it resolves, the result is all of it or none of it. A SQLite implementation must pass the `durabilityReport()` check in section 13 | FR-027, FR-039 |
| 18 | `readStateAt` returns exactly the files live at the given position, across all pages, and the position record of an undo point is kept until that undo point is deleted | FR-126, FR-128, FR-129 |
| 19 | `applyPlainFile` sets `File.lastAppliedRevision`, and ends any open `missing` finding for the path, in the same atomic step that marks the change `applied`, so a crash leaves all of them changed or none | FR-038, FR-141 |
| 20 | `scanDisk` reports each difference once under exactly one `DiskFinding` category. A finding equal to an open record is not recorded again, and the same difference returning after its record ended is recorded with the next `occurrence` | FR-132, FR-139 |
| 21 | The content of a `held` or `flagged` finding stays readable and protected from retention while the record is open | FR-139 |
| 22 | A step moves the current file aside, outside the vault tree, checks the hash of the bytes it moved, and keeps them recoverable across a crash until that check passes. If the check fails, those bytes are put back or kept as a disk finding. The kit lands an edit between the check and the rename, and that edit must survive | FR-142, Storage and Recovery Rules |
| 23 | `commit` refuses a transaction carrying a revision that the transaction's journal entry does not name. It throws or rejects and commits nothing, so no revision can exist without an entry | FR-011, FR-027 |

**The stored entry.** Rule 1 covers the whole `JournalEntry`, its `device` included (data-model 2.6). An entry committed with no `device` field, as an earlier version committed it, reads as `device: null`, and a page never serves the field (FR-011).

**Double.** `InMemoryServerStore` keeps durable and volatile layers. `scanDisk` returns scripted findings. It exposes `crash()`, `compact()`, scripted flush delays (SP-002), scripted plain-file failure (SP-003), and mutation counters used to prove INV-8.

## 8. RestoreEvidencePort

```ts
export type StartupReport =
 | { kind: "ok" }
 | { kind: "journal-behind" }
 | { kind: "hold"; reason: "wrong-volume" | "journal-unusable" | "rebuild-running" };

export interface RestoreEvidencePort {
  startupCheck(): MaybePromise<StartupReport>;
  recordServed(state: ServedState): MaybePromise<void>;   // after commit, before any send exposing it
  acceptJournal(state: ServedState): MaybePromise<void>;  // after a new epoch commits
  adoptVolume(): MaybePromise<void>; // the owner adopted this volume, repeating it is harmless
}
```

**Conformance.** After a recorded served state is replaced by an older copy of the journal, `startupCheck` returns `journal-behind`. Evidence for a state is flushed before any response exposes that state, and is stored so that a database restore alone cannot erase it. A crash between `commit` and `recordServed` never reports `journal-behind`. After `acceptJournal`, `startupCheck` returns `ok` until the journal is replaced again. A volume or journal problem is reported first as a `hold`. After `adoptVolume` resolves, durably, `startupCheck` no longer reports `wrong-volume` for that volume, including after `crashAndReopen`. Once the owner has adopted the volume or the recovery has finished, `startupCheck` runs again and returns `journal-behind` if the journal is behind the evidence (FR-131).

**Double.** Returns scripted reports. It also simulates a restored older journal and `rebuild-journal` for the kernel (SP-157, SP-167, SP-172, SP-213).

## 9. AuthPort and DeviceIdentityPort

```ts
export interface AuthPort {
  authenticate(
    token: string,
    vault: VaultId,
  ): MaybePromise<
    { kind: "valid"; device: DeviceId; issuedUnderEpoch: EpochId } | { kind: "invalid" }
  >;
  bindLineage(device: DeviceId, lineage: LineageId): MaybePromise<void>;
}
export interface DeviceIdentityPort {
  token(): MaybePromise<string | null>;   // stored outside the vault (FR-064)
}
```

Check 3 fails when `devicesSuspendedSince` is set and `issuedUnderEpoch` differs from the current epoch, so a device paired after a restore is not suspended. `bindLineage` runs before the cold-start begin response is sent, resolves only after the binding is durable, and repeating it is harmless.

**Conformance.** A token is scoped to one user and one vault. An invalid token records nothing for any device (SP-280).

## 10. DeviceStore and LocalVault

```ts
export interface DeviceStore {
  load(): MaybePromise<DeviceStoreSnapshot | { kind: "lost" }>;
  commit(transaction: DeviceTransaction): MaybePromise<void>;       // atomic and durable
  stage(hash: ContentHash, bytes: Uint8Array): MaybePromise<void>; // the core computes hash through ContentHasher
  readStaged(hash: ContentHash, range?: ByteRange): MaybePromise<Uint8Array | null>; // the read-staged effect
}

export interface LocalVault {
  read(path: VaultPath): MaybePromise<Uint8Array | null>;
  hash(path: VaultPath): MaybePromise<ContentHash | null>;
  applyIntent(intent: VaultIntent): MaybePromise<IntentResult>;     // idempotent, checks expectedSource and expectedTarget
  list(): MaybePromise<readonly LocalFileInfo[]>;
}
```

**Conformance.**

1. `commit` is atomic and durable. After it resolves, `crashAndReopen` returns the whole transaction. Before it resolves, the result is all of it or none of it.
   - A commit writes in proportion to what it changes. Two lists grow with the vault, and a commit need not name what the store holds of them. With `keepDecided`, the store keeps the first that many decided offers it holds, and `state.coldStart.decidedOffers` names the ones after them. An intent named in `keepSteps` is put with an empty `steps` and keeps the steps the store holds, with those of `putSteps` in their places. Without them the list in the commit is the whole list. A commit that keeps what the store does not hold changes nothing and throws. `load` always returns both lists whole.
   - A store written before this holds the decided offers inside its state record and the steps inside their intents. It is read as it is and changed to the new form in one atomic step, or not at all.
2. A partly lost store reports `lost`, because its `storeStamp` values disagree.
3. `applyIntent` is idempotent and refuses to overwrite content that no longer matches `expectedSource` or `expectedTarget`, reporting that it wrote nothing.
4. Real vault events are delivered, so a missing file is never reported as a delete (FR-045).
5. `stage` resolves only after the bytes are durable, and `readStaged` returns identical bytes after a crash, for the whole content or for a byte range.
6. `applyIntent` replaces a file atomically. After `crashAndReopen` at any point inside it, the path holds exactly the old bytes, exactly the new bytes, or nothing with the new bytes recoverable from a temporary file outside the vault. A partial mix is never visible at the path.
7. An echo of `applyIntent` never reaches the core, and nothing else is suppressed (FR-130). The decision uses current state as well as the expectation:
   - A create or modify event is suppressed only while that intent's echo is pending for the path and the file's current hash equals the hash the intent wrote.
   - Any event for a path that reaches the core ends that path's pending echo, so a user's revert to the written content also reaches the core.
   - A rename event is suppressed only when the source is absent and the target holds the expected hash.
   - A delete event with a file present at the path never creates a delete, including a late echo after a later write or a user's re-creation.
   - A delete event with the file absent, a live binding or a queued create whose file, after its queued moves, is at that path, and no open intent that vacates that path always reaches the core, so a lost echo can never swallow a real delete.
   - A delete event at a path that an open intent vacates, or has moved a file onto, also reaches the core, which keeps it and decides it once the step has settled (FR-144).
   - An intent vacates a path while a `remove`, `remove-held` or `move` intent for that path is open, while a `write` intent whose `toPath` differs from its `path` is moving the file from that path, and while any source or temporary step of a `group-move`, including a `waiting` group or a group resumed after a crash, has moved or is moving a file away from that path.
   - Moving a member back from a temporary path ends that step, and its create event at the source is suppressed only when the file holds the member's expected hash.

   A move to a temporary path outside the vault is delivered as a delete event at the source, and a move back is delivered as a create event at the source. The kit covers a save with different content during the delay, a revert during the delay, a lost delete echo, a late delete echo, a delete echo from a move to a temporary path, and a move back from a temporary path.

**Double.** `LocalVaultDouble` models user edits, modification times taken from a skewable clock, scripted crashes inside an intent, a fault mode that leaves a prefix of the new bytes at the path, and echoes delivered after a delay drawn from `effect-latency` and suppressed under rule 7.

## 11. DeviceCapabilities and StatusSink

```ts
export interface DeviceCapabilities {
  canRepresent(path: VaultPath): boolean;
  fitsOnDevice(size: number): boolean;
  inSelectiveSync(rules: SelectiveSyncRules, path: VaultPath): boolean;
}
export interface DeviceCapabilitiesSource {
  selectiveSyncRules(): MaybePromise<SelectiveSyncRules>;  // read through the read-capabilities effect
}
export interface StatusSink {
  status(state: "synced" | "syncing" | "offline" | "error", detail: StatusDetail): void;
  notify(code: UserMessageCode, detail: UserMessageDetail): void;
}
```

The cores emit message **codes**, never user-facing text. `obsidian-plugin-client` translates them into plain language (Principle X).

**Conformance.** `DeviceCapabilities` is pure: the same arguments always give the same answer. `selectiveSyncRules` returns the rules current when it is called. `StatusSink` receives every status and notification once, in order, and never throws into the core.

**Doubles.** `ScriptedDeviceCapabilities` and `RecordingStatusSink`.

## 12. AlertSink and DeviceStateView

```ts
export interface AlertSink {
  alert(alert: OwnerAlert): void;
}
export interface DeviceStateView {
  devices(vault: VaultId): MaybePromise<DeviceState[]>;
} // FR-105
```

`OwnerAlert` is a discriminated union covering quota, plain-file failure, suspected restore, unverified value, superseded lineage, replaced lineage, sequence exhaustion, wrong volume, unusable journal, commit recheck exhausted, disk changes held and conflict-copy paths exhausted.

**Conformance.** `AlertSink` receives every alert once, in order, and never throws into the core. `DeviceStateView` returns exactly one entry per device of the vault, reports lag as a count of journal entries and never by subtracting sequences, and reflects the last accepted report and the server's own contact time.

**Double.** `RecordingAlertSink`. `DeviceStateView` has no double: the production view in `server-core` runs over `InMemoryServerStore`.

## 13. Conformance test kit

Each interface has a function such as `runMergePolicyConformance(harness)`, exported from the owning package's `testing` entry point. A kit takes a harness: `{ make, crashAndReopen, flushLog, assert, protect }`. `crashAndReopen` discards everything the implementation has not flushed, `flushLog` records each flush, and `protect` records a retention pin or an undo point through the implementation's store commit. A real implementation must run on the kit's fault-injecting storage layer. Kits use only `harness.assert`, so they import no Node module. The harness also provides `storageIo`, the only route an implementation may use for plain-file and blob I/O, and `durabilityReport()`. `storageIo` records each file and directory flush and drops unflushed writes on `crashAndReopen`. SQLite cannot be placed on that layer, so its kit reads `journal_mode` and `synchronous` back from every open connection through `durabilityReport()` and fails unless they are `wal` and `full`. The doubles must pass the kit in this feature. Each later feature must run the same kit against its real implementation.

## 14. CryptoPort

```ts
export interface CryptoPort {
  hash(bytes: Uint8Array): Uint8Array;
  tag(domain: string, fields: readonly Uint8Array[]): AuthTag;
  verify(domain: string, fields: readonly Uint8Array[], tag: AuthTag): boolean;
  generation(): number;
}
```

`load-boot` compares `generation()` with `ServerMeta.secretGeneration` to report `secretStatus`.

**Conformance.** The secret and its generation survive restart and are restored with server state. `rebuild-journal` keeps them. `verify` accepts exactly the tags `tag` produced for the same domain and fields under the current secret.

**Double.** `FixedSecretCrypto` uses a test secret and the plain TypeScript SHA-256 exported by `protocol`.

## 15. ContentHasher

```ts
export interface ContentHasher {
  hash(bytes: Uint8Array): MaybePromise<ContentHash>; // the hash-content effect
}
```

The device core hashes file content only through this interface, so hashing a large attachment never runs inside a machine step (FR-136). `obsidian-plugin-client` may implement it with WebCrypto.

**Conformance.** Returns the SHA-256 of exactly the given bytes, matches fixed vectors, gives the same result for the same bytes, and does not change the bytes.

**Double.** `Sha256ContentHasher` uses the pure `sha256` function exported by `protocol`.
