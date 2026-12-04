---

## description: "Task list for the sync protocol feature"

# Tasks: Sync Protocol

**Input**: Design documents from `specs/001-sync-protocol/`

**Prerequisites**: plan.md, spec.md, data-model.md, research.md, quickstart.md, contracts/

**Tests**: Mandatory. Constitution Principle XII makes every WHEN/THEN scenario an automated test, so each of the 388 scenarios is assigned to exactly one task below. Unit and conformance tests are named in the task that writes the code they cover.

**Organization**: Phases 1 and 2 hold shared foundations. Each story phase then adds the server and device behaviour for that story together with its scenario tests. Phase 14 holds the proof.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel with the adjacent [P] tasks (different files, no dependency on an incomplete task)
- **[Story]**: The user story the task belongs to (US1 to US11)
- Every task names exact file paths

## Conventions

- **Paths** are relative to the repository root. The workspace layout is in the plan's Project Structure. Where the plan names only a directory, a task names the file inside it.
- **Scenario IDs** appear on a task line only in the one task that owns them. Each `scenario()` call declares one ID, as a string literal, in the test file the plan's Scenario traceability table names.
- **Requirement IDs** in parentheses at the end of a task are the requirements that task implements.
- **Field citations** name `data-model.md` and the exact `Entity.field`. The data model stays the only source of each constraint.
- **Crash point names** come from `contracts/simulation-kernel.md` section 4. Rule names such as B1 or D1 in a `repo-checks` task come from `contracts/repo-checks.md` and are unrelated to crash points with similar names.
- **Scenario world**: a scenario task may add the handles it needs to `packages/scenarios/src/world.ts`, such as owner actions or a scripted rollback.
- **Machine wiring**: a task that adds a request kind, owner action, input or effect handler also registers it in that package's `machine.ts`.
- **Commits**: every commit carries a DCO `Signed-off-by` line from the first commit onward.

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Create the workspace, the compiler and lint settings, every `repo-checks` check and the CI skeleton. The checks exist before the code they guard (plan build order, step 1).

### Workspace

- [x] T001 Create the private workspace root: `package.json` (workspaces `packages/*`, licence `AGPL-3.0-only`, engines `>=24.19.0 <25 || >=26.13.1 <27`, exact dev dependencies `typescript` 7.0.2, `@types/node` 24.19.2, `@biomejs/biome` 2.6.8, and every npm script listed in `specs/001-sync-protocol/contracts/repo-checks.md` section 7), `.node-version` (24.22.3), `.npmrc` (`save-exact`, `ignore-scripts`, `engine-strict`) and `LICENSE` (AGPL-3.0).
- [x] T002 Create `tsconfig.base.json` (strict, target ES2023, `erasableSyntaxOnly`, composite) and the root `tsconfig.json` that lists every package's `src` and `test` project and the `packages/scenarios/test-helper` project, so `tsc -b` emits `dist/src`, `dist/test` and `dist/test-helper`.
- [x] T003 [P] Create `biome.json` with the formatter and the lint rules `noNodejsModules`, `noRestrictedGlobals` and `noTsIgnore`, the first two scoped to `packages/protocol/src` and `packages/device-core/src` (research R-7, R-24).
- [x] T004 [P] Scaffold the MIT packages `packages/protocol/package.json` and `packages/device-core/package.json`, each with `license: MIT`, a `LICENSE` file, `exports` for the main and `testing` entry points pointing at `dist/src/*.js`, a `#src/*` import map, a source TypeScript project with no ambient types and only the ES2023 library, a separate test project, and an empty index file. `device-core` depends only on `protocol`.
- [x] T005 [P] Scaffold the AGPL-3.0-only packages `packages/server-core/package.json` (depends on `protocol`), `packages/sim-kernel/package.json` (private, depends on `protocol`, `device-core`, `server-core`), `packages/scenarios/package.json` (private, depends on all of those) and `packages/repo-checks/package.json` (private, no dependencies), each with `exports` (including a `testing` entry point for `server-core`), a source TypeScript project, a separate test project and an empty index file, and give `scenarios` a third project for its helper tests.
- [x] T006 [P] Create the recorded data files: `packages/sim-kernel/seed-budget.json` holding 1,000 seeds with `lastChangedBy` set to `spec FR-113` (FR-113), an empty `packages/sim-kernel/regressions/seeds.json`, `packages/sim-kernel/regressions/schedules/.gitkeep`, an empty `packages/sim-kernel/golden/trace-digests.json` and an empty `licences/wasm-manifest.json`.
- [x] T007 Run `npm install` now that every workspace exists, producing the `package-lock.json` that `npm ci` will accept.

### Repository checks (fixtures prove that each rule rejects a planted violation)

- [x] T008 Implement the check runner in `packages/repo-checks/src/cli.ts` and `packages/repo-checks/src/report.ts`: subcommand dispatch, one line per violation with file and reason, and exit codes 0 (pass), 1 (violation) and 2 (the check could not run).
- [x] T009 Implement the comment-aware, string-aware and template-aware tokenizer in `packages/repo-checks/src/scanner/tokenizer.ts`, with tests in `packages/repo-checks/test/tokenizer.test.ts` proving a forbidden word in a comment or string is not reported and aliasing through a string does not hide a real use.
- [x] T010 [P] Implement `boundaries` rules B1 to B4 (licence direction, with each package's own `src/testing/**` exempt from B4) in `packages/repo-checks/src/boundaries/licence-direction.ts`, with passing and failing fixtures under `packages/repo-checks/test/fixtures/boundaries/licence-direction/` and tests in `packages/repo-checks/test/boundaries-licence-direction.test.ts`.
- [x] T011 [P] Implement `boundaries` rules B5 to B8 (plugin-safe MIT code, including the `tsc --listFilesOnly` program audit) in `packages/repo-checks/src/boundaries/plugin-safe.ts`, with fixtures under `packages/repo-checks/test/fixtures/boundaries/plugin-safe/` and tests in `packages/repo-checks/test/boundaries-plugin-safe.test.ts`.
- [x] T012 [P] Implement `boundaries` rules B9 to B14 (sans-I/O and determinism, including the scan of emitted `dist/src/**/*.js` and the two `sim-kernel` exceptions) in `packages/repo-checks/src/boundaries/sans-io.ts`, with fixtures under `packages/repo-checks/test/fixtures/boundaries/sans-io/` and tests in `packages/repo-checks/test/boundaries-sans-io.test.ts`.
- [x] T013 [P] Implement the `licences` check (scope walk through `package-lock.json`, SPDX evaluation and the allow-list in `specs/001-sync-protocol/contracts/repo-checks.md` section 2) in `packages/repo-checks/src/licences/spdx.ts`, with fixtures under `packages/repo-checks/test/fixtures/licences/spdx/` and tests in `packages/repo-checks/test/licences-spdx.test.ts`.
- [x] T014 [P] Implement WASM detection for the `licences` check (raw header, base64 in every alignment, hex, escapes, numeric arrays, the `WebAssembly` identifier, and manifest matching against `licences/wasm-manifest.json`) in `packages/repo-checks/src/licences/wasm.ts`, with fixtures under `packages/repo-checks/test/fixtures/licences/wasm/` and tests in `packages/repo-checks/test/licences-wasm.test.ts`.
- [x] T015 [P] Implement the `trace` check rules T1 to T7 (spec parsing, literal declarations, no `skip`, `todo` or `only`, JUnit results) in `packages/repo-checks/src/trace.ts`, with fixtures under `packages/repo-checks/test/fixtures/trace/` and tests in `packages/repo-checks/test/trace.test.ts`.
- [x] T016 [P] Implement the `dco` check rules D1 to D3 and the CI range table in `specs/001-sync-protocol/contracts/repo-checks.md` section 4 in `packages/repo-checks/src/dco.ts`, with fixtures under `packages/repo-checks/test/fixtures/dco/` and tests in `packages/repo-checks/test/dco.test.ts`.
- [x] T017 [P] Implement the `seed-budget` check rules S1 to S4 in `packages/repo-checks/src/seed-budget.ts`, with fixtures under `packages/repo-checks/test/fixtures/seed-budget/` and tests in `packages/repo-checks/test/seed-budget.test.ts`.
- [x] T018 Register the `boundaries`, `licences`, `trace`, `dco` and `seed-budget` subcommands in `packages/repo-checks/src/cli.ts` and add an end-to-end exit-code test in `packages/repo-checks/test/cli.test.ts`.

### CI skeleton

- [x] T019 Create `.github/workflows/ci.yml` with the `dco`, `lint`, `typecheck` and `unit` jobs from `specs/001-sync-protocol/contracts/repo-checks.md` section 6: top-level `contents: read`, `persist-credentials: false`, `npm ci`, the three pinned action SHAs, and the Node versions and timeouts that section gives.
- [x] T020 Checkpoint for Phase 1: from the repository root, `npm ci`, `npm run build`, `npm run lint`, `npm run test:unit` and `node packages/repo-checks/dist/src/cli.js dco --range main..HEAD` must all exit 0, as `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Build the shared protocol, every Table H interface with its double and conformance kit, both machine skeletons, the kernel's scheduler, driver, ghost ledger and invariants, and the scenario test world (plan build order, steps 2 and 3, with the skeletons of steps 4 to 6).

**Critical**: No user story work can begin until this phase is complete.

### Protocol package

- [x] T021 [P] Implement `Seq`, `Counter`, `SafeCount`, `ByteSize`, `ChunkIndex` and `ServerTimeMs` in `packages/protocol/src/numbers.ts` and their validating codec in `packages/protocol/src/codec/numbers.ts`, following `data-model.md` section 1.1 rules N1 to N4 and N7, with round-trip tests above 2^53 in `packages/protocol/test/numbers.test.ts`.
- [x] T022 [P] Implement the identifier types and the authenticated value shapes in `packages/protocol/src/ids.ts`, following `data-model.md` sections 1.2 and 1.3 (`OperationId`, `FileId`, `RevisionId`, `LineageId`, `ColdStartId`, `HoldId`, `EpochId`, `ContentHash`, `HistoryCheck`, `AuthTag`, `VaultPath`, `CanonicalKey`, `SignedEpoch`, `SignedLineage`, `JournalPosition`, `RevisionRef`, rules A1 to A4), with format tests in `packages/protocol/test/ids.test.ts` (FR-005, FR-019).
- [x] T023 [P] Implement `Step`, `Machine`, `MachineConfig`, `DeviceEnv`, `ServerEnv` and the effect base types in `packages/protocol/src/machine.ts`, per `specs/001-sync-protocol/contracts/machine-interface.md` sections 1 and 2 (rules M1 to M8).
- [x] T024 [P] Add the single `PRODUCT_NAME` constant in `packages/protocol/src/product.ts`.
- [x] T025 Define the operation and request messages, including `ConfirmHeldRequest`, in `packages/protocol/src/messages/operations.ts` and `packages/protocol/src/messages/requests.ts`, per `specs/001-sync-protocol/contracts/wire-protocol.md` sections 3 and 4 (FR-013, FR-018, FR-092, FR-104).
- [x] T026 [P] Define the response messages, including `OfferResponse`, `ReportResponse` and `ConfirmHeldResponse`, and the required-field table for each outcome in `packages/protocol/src/messages/responses.ts`, per `specs/001-sync-protocol/contracts/wire-protocol.md` section 5 (FR-017, FR-047, FR-075, FR-086).
- [x] T027 [P] Define transfer requests, capabilities and hints in `packages/protocol/src/messages/transfer.ts`, per `specs/001-sync-protocol/contracts/wire-protocol.md` section 7 (FR-094, FR-095, FR-102).
- [x] T028 Export Tables O and R as data in `packages/protocol/src/outcomes.ts`: outcome classes, rejection codes, check order and device reactions, with table-shape tests in `packages/protocol/test/outcomes.test.ts` (FR-015, FR-016).
- [x] T029 Implement two-stage decoding and encoding in `packages/protocol/src/codec/decode.ts` and `packages/protocol/src/codec/encode.ts`, per `specs/001-sync-protocol/contracts/wire-protocol.md` rules W1 to W6, with tests in `packages/protocol/test/codec.test.ts`, including malformed bodies and fields that must never be ignored in a cold-start request.
- [x] T030 [P] Implement the canonical byte encoding in `packages/protocol/src/codec/canonical.ts`, per `specs/001-sync-protocol/contracts/wire-protocol.md` section 8, with fixed vectors in `packages/protocol/test/canonical.test.ts`.
- [x] T031 [P] Implement `PROTOCOL_VERSION_CURRENT`, `PROTOCOL_VERSION_PREVIOUS`, `VersionCodec`, `VersionRegistry` and the version 1 codec in `packages/protocol/src/versions.ts`, with tests in `packages/protocol/test/versions.test.ts` (FR-086, FR-087).
- [x] T032 [P] Define the device sync entities in `packages/protocol/src/ports/device-sync-state.ts`: `data-model.md` `DeviceSyncState.storeStamp`, `DeviceSyncState.epoch`, `DeviceSyncState.lineage`, `DeviceSyncState.counter`, `DeviceSyncState.cursor`, `DeviceSyncState.seen`, `DeviceSyncState.outstanding`, `DeviceSyncState.lastPull`, `DeviceSyncState.firstPullPending`, `DeviceSyncState.coldStart`, `Binding.fileId`, `Binding.path`, `Binding.canonicalKey`, `Binding.base`, `Binding.baseHash`, `Binding.heldContentSeq`, `Binding.lastAck`, `Binding.appliedSeq`, `Binding.needsCurrent`, `Binding.pending`, `QueueItem.operationId`, `QueueItem.position`, `QueueItem.kind`, `QueueItem.status`, `QueueItem.target`, `QueueItem.base`, `QueueItem.contentHash`, `QueueItem.deviceVersionHash`, `QueueItem.derivedFromHash`, `QueueItem.derivedFromPath`, `QueueItem.staleRounds`, `QueueItem.movedOutOfSyncedSet`, `QueueItem.fromQueuedOperation`, `StagedContent.contentHash`, `StagedContent.bytesRef`.
- [x] T033 [P] Define the device item, intent and reconcile entities in `packages/protocol/src/ports/device-items.ts`: `data-model.md` `BlockedItem.path`, `BlockedItem.reason`, `BlockedItem.fileId`, `BlockedItem.operationId`, `BlockedItem.contentHash`, `HeldItem.path`, `HeldItem.contentHash`, `HeldItem.fileId`, `HeldItem.epoch`, `MissingItem.fileId`, `MissingItem.path`, `MissingItem.holdId`, `LocalExclusion.fileId`, `LocalExclusion.path`, `LocalExclusion.kind`, `VaultIntent.intentId`, `VaultIntent.action`, `VaultIntent.started`, `VaultIntent.awaitingCopy`, `VaultIntent.waiting`, `data-model.md` `VaultIntent.steps`, `data-model.md` `VaultIntent.nextStep`, `VaultIntent.path`, `VaultIntent.toPath`, `VaultIntent.contentHash`, `VaultIntent.expectedSource`, `VaultIntent.expectedTarget`, `ColdStartProgress.coldStartId`, `ColdStartProgress.beganUnder`, `ColdStartProgress.lineage`, `ColdStartProgress.snapshot`, `ColdStartProgress.seen`, `ColdStartProgress.manifestPage`, `ColdStartProgress.decidedOffers`, `ColdStartProgress.frozenOffers`.
- [x] T034 Define the shared Table H interfaces in `packages/protocol/src/ports/index.ts`: `PathPolicy`, `ConflictCopyPathPolicy`, `MergePolicy`, `HeldItemChoices` with its `HeldItemChoice` and `MissingItemChoice` values, `CryptoPort`, `DeviceIdentityPort`, `DeviceStore`, `LocalVault`, `ContentHasher`, `DeviceCapabilities`, `DeviceCapabilitiesSource` and `StatusSink`, per `specs/001-sync-protocol/contracts/table-h-interfaces.md` (FR-064, FR-108).

### Server entities and interfaces

- [x] T035 [P] Define the journal entities in `packages/server-core/src/ports/entities-journal.ts`: `data-model.md` `ServerMeta.currentEpoch`, `ServerMeta.secretGeneration`, `ServerMeta.secretReplaced`, `ServerMeta.syncHold`, `ServerMeta.evidenceAcceptPending`, `ServerMeta.devicesSuspendedSince`, `EpochRecord.epoch`, `EpochRecord.status`, `EpochRecord.origin`, `EpochRecord.cause`, `EpochRecord.createdAt`, `Vault.vaultId`, `Vault.nextSeq`, `Vault.head`, `Vault.headCheck`, `Vault.entryCount`, `File.fileId`, `File.vaultId`, `File.path`, `File.canonicalKey`, `File.state`, `File.latestRevision`, `File.latestContentRevision`, `File.latestPathRevision`, `File.conflictCopyOf`, `File.lastAppliedRevision`, `Revision.revisionId`, `Revision.fileId`, `Revision.parents`, `Revision.contentHash`, `Revision.size`, `Revision.path`, `Revision.canonicalKey`, `Revision.state`, `Revision.changes`, `Revision.origin`, `Revision.operationId`, `Revision.seq`, `Revision.fileOrdinal`, `Revision.role`, `Revision.envelope`, `JournalEntry.vaultId`, `JournalEntry.seq`, `JournalEntry.kind`, `JournalEntry.fileId`, `JournalEntry.revisions`, `JournalEntry.members`, `JournalEntry.operationId`, `JournalEntry.autoMerged`, `JournalEntry.holdId`, `JournalEntry.device`, `JournalEntry.envelope`, `PositionRecord.vaultId`, `PositionRecord.seq`, `PositionRecord.check`, `OperationRecord.vaultId`, `OperationRecord.operationId`, `OperationRecord.kind`, `OperationRecord.target`, `OperationRecord.base`, `OperationRecord.contentHash`, `OperationRecord.outcome`, `OperationRecord.result`, `OperationRecord.decidedAtHead`.
- [x] T036 [P] Define the device-facing server entities in `packages/server-core/src/ports/entities-device.ts`: `data-model.md` `DeviceRecord.deviceId`, `DeviceRecord.vaultId`, `DeviceRecord.currentLineage`, `DeviceRecord.lastCounter`, `DeviceRecord.lastRequestDigest`, `DeviceRecord.lastDeclaredCursor`, `DeviceRecord.reconcileOpen`, `DeviceRecord.cursorAdvancedAt`, `DeviceRecord.lastAckAt`, `DeviceRecord.report`, `DeviceRecord.lastContactAt`, `DeviceRecord.lastRejection`, `DeviceRecord.flags`, `LineageRecord.lineage`, `LineageRecord.deviceId`, `LineageRecord.epoch`, `LineageRecord.status`, `ColdStartRecord.deviceId`, `ColdStartRecord.coldStartId`, `ColdStartRecord.lineage`, `ColdStartRecord.epoch`, `UploadSession.vaultId`, `UploadSession.deviceId`, `UploadSession.contentHash`, `UploadSession.epoch`, `UploadSession.chunkSize`, `UploadSession.totalSize`, `UploadSession.received`, `UploadSession.lastActivityAt`, `DeleteHold.holdId`, `DeleteHold.vaultId`, `DeleteHold.fileId`, `DeleteHold.base`, `DeleteHold.operationId`, `DeleteHold.deviceId`, `DeleteHold.state`, `SyncHold.reason`, `SyncHold.startedAt`, `SyncHold.evidenceEpochs`.
- [x] T037 [P] Define the plain-file and restore job entities in `packages/server-core/src/ports/entities-jobs.ts`: `data-model.md` `PendingPlainChange.vaultId`, `PendingPlainChange.seq`, `PendingPlainChange.ordinal`, `PendingPlainChange.fileId`, `PendingPlainChange.action`, `PendingPlainChange.fromPath`, `PendingPlainChange.toPath`, `PendingPlainChange.contentHash`, `PendingPlainChange.state`, `PendingPlainChange.preservedDiskHashes`, `UndoPoint.undoPointId`, `UndoPoint.vaultId`, `UndoPoint.position`, `UndoPoint.restorePosition`, `UndoPoint.restoreJobId`, `UndoPoint.createdAt`, `VaultRestoreJob.jobId`, `VaultRestoreJob.kind`, `VaultRestoreJob.vaultId`, `VaultRestoreJob.undoPointId`, `VaultRestoreJob.nextFile`, `VaultRestoreJob.state`, `VaultRestoreJob.listed`, `DiskFindingRecord.findingId`, `DiskFindingRecord.occurrence`, `DiskFindingRecord.baseRevision`, `DiskFindingRecord.unavailableReason`, `DiskFindingRecord.vaultId`, `DiskFindingRecord.category`, `DiskFindingRecord.path`, `DiskFindingRecord.fileId`, `DiskFindingRecord.contentHash`, `DiskFindingRecord.state`, `DiskFindingRecord.foundAt`.
- [x] T038 Define the server-only Table H interfaces in `packages/server-core/src/ports/index.ts`: `ServerStore` with `DiskFinding` and `PlainFileResult`, `RetentionPort`, `RestoreEvidencePort` with `adoptVolume`, `AuthPort`, `DeleteGuardPort` with `consultDiskChanges`, `AlertSink` and `DeviceStateView`, per `specs/001-sync-protocol/contracts/table-h-interfaces.md` sections 4, 6, 7, 8, 9 and 12 (FR-108).

### Doubles and conformance kits

- [x] T039 Implement the shared conformance harness (`make`, `crashAndReopen`, `flushLog`, `assert`, `protect`, `storageIo`, `durabilityReport`) in `packages/protocol/src/testing/conformance/harness.ts`, per `specs/001-sync-protocol/contracts/table-h-interfaces.md` section 13, importing no Node module.
- [x] T040 [P] Implement `ScriptedPathPolicy` in `packages/protocol/src/testing/scripted-path-policy.ts`, the kit `runPathPolicyConformance` with its ASCII vector set in `packages/protocol/src/testing/conformance/path-policy.ts`, and the double's kit run in `packages/protocol/test/path-policy-conformance.test.ts`.
- [x] T041 [P] Implement `RevisionSuffixCopyPath` with the 16-attempt directory rule and a scripted all-occupied mode in `packages/protocol/src/testing/revision-suffix-copy-path.ts`, the kit `runConflictCopyPathConformance` with a blocked-directory case in `packages/protocol/src/testing/conformance/conflict-copy-path.ts`, and its kit run in `packages/protocol/test/conflict-copy-path-conformance.test.ts` (FR-133).
- [x] T042 [P] Implement `ScriptedMergePolicy` in `packages/protocol/src/testing/scripted-merge-policy.ts`, the kit `runMergePolicyConformance` in `packages/protocol/src/testing/conformance/merge-policy.ts`, and its kit run in `packages/protocol/test/merge-policy-conformance.test.ts`.
- [x] T043 [P] Implement plain TypeScript SHA-256 and HMAC-SHA-256 in `packages/protocol/src/sha256.ts`, `FixedSecretCrypto` in `packages/protocol/src/testing/fixed-secret-crypto.ts`, the kit `runCryptoPortConformance` in `packages/protocol/src/testing/conformance/crypto-port.ts`, and tests in `packages/protocol/test/crypto-conformance.test.ts` that check the implementation against `node:crypto` vectors (kernel rule K9).
- [x] T044 [P] Implement `RecordingHeldItemChoices` in `packages/device-core/src/testing/recording-held-item-choices.ts` and `InMemoryDeviceIdentity` in `packages/device-core/src/testing/in-memory-device-identity.ts`, the kits `runHeldItemChoicesConformance` and `runDeviceIdentityConformance` in `packages/protocol/src/testing/conformance/held-item-choices.ts` and `packages/protocol/src/testing/conformance/device-identity.ts`, and their kit runs in `packages/device-core/test/choices-identity-conformance.test.ts`.
- [x] T045 [P] Implement `InMemoryDeviceStore` in `packages/device-core/src/testing/in-memory-device-store.ts`, with atomic commit, staged bytes readable whole or by byte range, partial loss and `storeStamp` disagreement, the kit `runDeviceStoreConformance` (rules 1, 2 and 5) in `packages/protocol/src/testing/conformance/device-store.ts`, and its kit run in `packages/device-core/test/device-store-conformance.test.ts`.
- [x] T046 [P] Implement `LocalVaultDouble` in `packages/device-core/src/testing/local-vault-double.ts`, with user edits, skewable modification times, crashes inside an intent, the prefix-write fault mode, group-move failures a move to a temporary path delivered as a delete event at the source and a move back as a create event there, and echoes delayed then decided from current state under rule 7, the kit `runLocalVaultConformance` (rules 3, 4, 6 and 7, with cases for a user save and a revert during the echo delay, a lost delete echo, a late delete echo, the delete echo of a move to a temporary path and a move back from one) in `packages/protocol/src/testing/conformance/local-vault.ts`, and its kit run in `packages/device-core/test/local-vault-conformance.test.ts` (FR-130).
- [x] T047 [P] Implement `Sha256ContentHasher` over the pure `sha256` function in `packages/device-core/src/testing/sha256-content-hasher.ts`, the kit `runContentHasherConformance` in `packages/protocol/src/testing/conformance/content-hasher.ts`, and its kit run in `packages/device-core/test/content-hasher-conformance.test.ts` (FR-136).
- [x] T048 [P] Implement `ScriptedDeviceCapabilities` (also serving as `DeviceCapabilitiesSource`) in `packages/device-core/src/testing/scripted-device-capabilities.ts` and `RecordingStatusSink` in `packages/device-core/src/testing/recording-status-sink.ts`, the kits in `packages/protocol/src/testing/conformance/device-capabilities.ts` and `packages/protocol/src/testing/conformance/status-sink.ts`, and their kit runs in `packages/device-core/test/capabilities-status-conformance.test.ts`.
- [x] T049 Implement the core of `InMemoryServerStore` in `packages/server-core/src/testing/in-memory-server-store.ts`: durable and volatile layers, all-or-nothing `commit` with `expect` and `content-gone`, facts reads, scripted flush delays, `crash()`, a mode that fails one commit precondition, and mutation counters that prove INV-8 (FR-022, FR-027, FR-039).
- [x] T050 Extend `packages/server-core/src/testing/in-memory-server-store.ts` with the plain-file model, scripted failures with cause `io` or `disk-changed`, `data-model.md` `File.lastAppliedRevision` set in the same step that marks a change applied, the overwrite allowed only when the disk holds one of `data-model.md` `PendingPlainChange.preservedDiskHashes`, an absent path with an open `missing` finding written and that finding ended in the same step, displaced bytes moved aside and checked, a scripted edit landing between the check and the rename, pending changes, upload sessions and chunks, `compact()` limited as FR-012 requires, position records that survive compaction, snapshot manifests, `readStateAt`, scripted findings for every `DiskFinding` category, retained finding content and quota.
- [x] T051 Implement the kit `runServerStoreConformance` covering rules 1 to 22 of `specs/001-sync-protocol/contracts/table-h-interfaces.md` section 7 in `packages/server-core/src/testing/conformance/server-store.ts`, and run it against the double in `packages/server-core/test/server-store-conformance.test.ts`.
- [x] T052 [P] Implement `ScriptedRetention` with retention pins and undo-point protection in `packages/server-core/src/testing/scripted-retention.ts`, the kit `runRetentionConformance`, which sets up protection through the harness hook `protect`, in `packages/server-core/src/testing/conformance/retention.ts`, and its kit run in `packages/server-core/test/retention-conformance.test.ts`.
- [x] T053 [P] Implement `ScriptedRestoreEvidence` with a durable `adoptVolume` in `packages/server-core/src/testing/scripted-restore-evidence.ts`, the kit `runRestoreEvidenceConformance`, with a case proving adoption survives a crash and repeats harmlessly, in `packages/server-core/src/testing/conformance/restore-evidence.ts`, and its kit run in `packages/server-core/test/restore-evidence-conformance.test.ts`.
- [x] T054 [P] Implement `ScriptedDeleteGuard` with scripted answers per operation and per disk-change batch in `packages/server-core/src/testing/scripted-delete-guard.ts`, the kit `runDeleteGuardConformance` in `packages/server-core/src/testing/conformance/delete-guard.ts`, and its kit run in `packages/server-core/test/delete-guard-conformance.test.ts` (FR-132).
- [x] T055 [P] Implement `AcceptAllAuth` with scripted suspension in `packages/server-core/src/testing/accept-all-auth.ts`, the kit `runAuthPortConformance` in `packages/server-core/src/testing/conformance/auth-port.ts`, and its kit run in `packages/server-core/test/auth-port-conformance.test.ts`.
- [x] T056 [P] Implement `RecordingAlertSink`, covering every `OwnerAlert` member in `specs/001-sync-protocol/contracts/table-h-interfaces.md` section 12, in `packages/server-core/src/testing/recording-alert-sink.ts`, the kit `runAlertSinkConformance` in `packages/server-core/src/testing/conformance/alert-sink.ts`, and its kit run in `packages/server-core/test/alert-sink-conformance.test.ts`.

### Machine skeletons

- [x] T057 [P] Implement the server machine skeleton in `packages/server-core/src/machine.ts` and `packages/server-core/src/effects.ts`: every input and effect from `specs/001-sync-protocol/contracts/machine-interface.md` sections 4.1 and 4.2, total input handling, the first-in, first-out write lane (FR-124), the server clock taken only from `env` (FR-008), with tests in `packages/server-core/test/machine-skeleton.test.ts`.
- [x] T058 [P] Implement the device machine skeleton in `packages/device-core/src/machine.ts`, `packages/device-core/src/effects.ts` and `packages/device-core/src/next-action.ts`: every input and effect from `specs/001-sync-protocol/contracts/machine-interface.md` sections 5.1 and 5.2, the phases in `data-model.md` section 5.2, and no clock in `env` (FR-008), with tests in `packages/device-core/test/machine-skeleton.test.ts`.

### Simulation kernel skeleton and scenario world

- [x] T059 [P] Implement named random streams (xoshiro128** seeded through SplitMix32 from the seed and a label, rule K4) in `packages/sim-kernel/src/rng.ts`, with stream-independence tests in `packages/sim-kernel/test/rng.test.ts`.
- [x] T060 [P] Implement the synchronous discrete-event scheduler (binary heap ordered by virtual time, then insertion counter, rules K2 and K3) in `packages/sim-kernel/src/scheduler.ts`, with tests in `packages/sim-kernel/test/scheduler.test.ts`.
- [x] T061 [P] Implement the event trace and its digest in `packages/sim-kernel/src/trace.ts`, with tests in `packages/sim-kernel/test/trace.test.ts`.
- [x] T062 [P] Implement the ambient guard that makes `Date`, `Math.random`, `performance`, timers, `fetch`, `crypto`, `process.hrtime` and `queueMicrotask` throw during a run (rule K5) in `packages/sim-kernel/src/ambient-guard.ts`, with tests in `packages/sim-kernel/test/ambient-guard.test.ts` (FR-109).
- [x] T063 [P] Define all 34 named crash points as data in `packages/sim-kernel/src/crash-points.ts` (groups S1 to S11, B1 to B4, D1 to D6, P1 to P4, C1 to C6 and V1 to V3, from `specs/001-sync-protocol/contracts/simulation-kernel.md` section 4), so scripted tests can crash at any of them.
- [x] T064 Implement the simulated network in `packages/sim-kernel/src/network.ts`: every message passes through the real codec (rule K8), a script can drop, delay, duplicate or reorder a chosen message, and the live-update hint channel can be dropped separately.
- [x] T065 Implement the effect driver in `packages/sim-kernel/src/driver.ts`: enforce rule M3, deliver every effect result as a scheduled event (K11), reject a `commit` with no `expect` entry for a changed file (K12), fail a double that returns a promise, and crash at named points by discarding machine state (M6), with tests in `packages/sim-kernel/test/driver.test.ts` (FR-109).
- [x] T066 Implement the ghost ledger in `packages/sim-kernel/src/ghost/ledger.ts`: an independent record of user actions, acknowledgements, server decisions, exemption causes, held-content confirmations and each `remove-local-copy` choice that shares no code with the cores.
- [x] T067 [P] Implement the checkers for INV-1 (with a `missing` finding exempt only while its path has no later commit that adds a plain-file change, and every exemption cause in `specs/001-sync-protocol/contracts/simulation-kernel.md` section 5), INV-2 and INV-10 (with confirmed removals of held items) in `packages/sim-kernel/src/invariants/convergence.ts`, with hand-built passing and failing states in `packages/sim-kernel/test/invariants-convergence.test.ts`.
- [x] T068 [P] Implement the checkers for INV-3 (with the `remove-local-copy` exemption), INV-4, INV-5, INV-6 and INV-8 in `packages/sim-kernel/src/invariants/journal.ts`, with hand-built passing and failing states in `packages/sim-kernel/test/invariants-journal.test.ts`.
- [x] T069 [P] Implement the checkers for INV-7 (a held item removed with no confirmation is a violation, and a version the user deleted before a crash discarded its recording is exempt), INV-9, INV-11 and INV-12 in `packages/sim-kernel/src/invariants/device.ts`, with hand-built passing and failing states in `packages/sim-kernel/test/invariants-device.test.ts`.
- [x] T070 Implement `runScripted`, `RunConfig`, `RunResult` and `Violation` in `packages/sim-kernel/src/run.ts`, wiring real cores, doubles, driver and ledger, and asserting every invariant except INV-9 after every run. T186 adds the INV-9 twin (FR-109, FR-111).
- [x] T071 Implement the scenario world's handles in `packages/scenarios/src/world.ts`: device and server handles, `crashAt`, `restart`, `settle`, and `world.expect` assertions over the kernel's true state, including `world.expect.violation`. T084 seeds the spec baseline.
- [x] T072 Implement the `scenario()` helper in `packages/scenarios/src/scenario.ts`: a literal scenario ID, the test name `<id>: <title>`, failure on no `world.expect` assertion and on no `world` action before the first assertion, except the report-backed scenarios (rule T8), failure on an undeclared violation and on a declared violation that does not occur (rule T9), the heal and settle phases after the test body, and `world.part` for a scenario with separately judged parts, with tests in `packages/scenarios/test-helper/scenario-helper.test.ts`.
- [x] T073 Checkpoint for Phase 2: `npm run build`, `npm run lint` and `npm run test:unit` must all exit 0, including every conformance kit run against its double, as `specs/001-sync-protocol/quickstart.md` validations 1 and 2 describe.

---

## Phase 3: User Story 1 - Every edit reaches the server exactly once (Priority: P1) MVP increment

**Goal**: However badly the network or either machine behaves, an edit ends up on the server exactly once, and the device never forgets it before the server has safely stored it.

**Independent Test**: Run one device against the server in the kernel, drop every message and crash each side at each step, then check that exactly one revision exists for each edit and that every device converges. This phase also builds the pull path, because each scenario run ends only when device B has caught up.

### Journal and decision tables

- [x] T074 [P] [US1] Implement sequence assignment in `packages/server-core/src/journal/sequence.ts`: strictly increasing sequences (FR-007), the restart gap by rejection sampling (FR-115, `data-model.md` rule N5), and the `sequence-exhausted` hold at the limit (rule N6), using `data-model.md` `Vault.nextSeq` and `Vault.head`, with tests in `packages/server-core/test/journal-sequence.test.ts`.
- [x] T075 [P] [US1] Implement the history-check chain and `entryDigest` in `packages/server-core/src/journal/chain.ts`, following `data-model.md` section 1.3 and `Vault.headCheck`, with fixed vectors in `packages/server-core/test/journal-chain.test.ts` (FR-010).
- [x] T076 [P] [US1] Implement authenticated epochs, lineages and positions and the position records in `packages/server-core/src/journal/positions.ts`, following `data-model.md` rules A1 to A4 and `PositionRecord.check`, with tests in `packages/server-core/test/journal-positions.test.ts` (FR-010).
- [x] T077 [P] [US1] Implement revision building in `packages/server-core/src/journal/revisions.ts`: random revision IDs, parents, content and path classification, ordering by `data-model.md` `Revision.fileOrdinal`, and upkeep of `File.latestRevision`, `File.latestContentRevision` and `File.latestPathRevision`, with tests in `packages/server-core/test/journal-revisions.test.ts` (FR-001, FR-003, FR-004, FR-005, FR-006).
- [x] T078 [P] [US1] Implement Table E as `decideEdit` in `packages/server-core/src/decide/edit.ts`, with a first-match test for every row in `packages/server-core/test/decide-edit.test.ts` (FR-028).
- [x] T079 [P] [US1] Implement Table C as `decideCreate` in `packages/server-core/src/decide/create.ts`, with a first-match test for every row in `packages/server-core/test/decide-create.test.ts` (FR-001, FR-031).
- [x] T080 [P] [US1] Implement Table V as `decideMove` in `packages/server-core/src/decide/move.ts`, including row 2a, with a first-match test for every row in `packages/server-core/test/decide-move.test.ts` (FR-002, FR-032).
- [x] T081 [P] [US1] Implement Table B as `decideFolderMove` in `packages/server-core/src/decide/folder-move.ts`, with a first-match test for every row in `packages/server-core/test/decide-folder-move.test.ts` (FR-033).
- [x] T082 [P] [US1] Implement Table D as `decideDelete` in `packages/server-core/src/decide/delete.ts`, with a first-match test for every row in `packages/server-core/test/decide-delete.test.ts` (FR-034).
- [x] T083 [US1] Implement Table R as the pure function `evaluateChecks` in `packages/server-core/src/checks/table-r.ts`: every check in order and every skip rule in `specs/001-sync-protocol/contracts/machine-interface.md` section 4.4, with one test per check and per skip rule in `packages/server-core/test/table-r.test.ts` (FR-015, FR-135, FR-056, FR-059, FR-060, FR-061, FR-067, FR-076, FR-079, FR-083, FR-092, FR-120).
- [x] T084 [US1] Seed the spec baseline (epoch E1, head 100, devices A and B synced, file F at R1) in `packages/scenarios/src/baseline.ts` through the real chain, position and revision code, so the starting state passes Table R checks 4a and 4b, with tests in `packages/scenarios/test-helper/baseline.test.ts`.

### Server write path

- [x] T085 [US1] Implement the request pipeline in `packages/server-core/src/request-pipeline.ts`: authenticate first, read facts, evaluate Table R, send a pure rejection that may touch only `data-model.md` `DeviceRecord.lastContactAt` and `DeviceRecord.lastRejection`, commit acceptance of `data-model.md` `DeviceRecord.lastCounter`, `DeviceRecord.lastRequestDigest`, `DeviceRecord.lastDeclaredCursor` and `DeviceRecord.report`, write `data-model.md` `DeviceRecord.cursorAdvancedAt` when the declared cursor advances, clear `data-model.md` `DeviceRecord.reconcileOpen` on the first accepted `pull`, answer a `report` with `ReportResponse`, and stamp every response with the epoch and version, with tests in `packages/server-core/test/request-pipeline.test.ts` (FR-013, FR-015, FR-017, FR-086, FR-104, INV-8).
- [x] T086 [US1] Implement the operation pipeline in `packages/server-core/src/operation-pipeline.ts`: independent decisions in listed order for create, edit, delete, move and folder-move operations, operation record lookup and reuse detection, `content-missing` and `retry-later` that record nothing, the write order blob, journal, `record-evidence`, plain file, result, commit a folder move as one entry at one sequence using `data-model.md` `JournalEntry.members`, and write `data-model.md` `DeviceRecord.lastAckAt` on an acknowledging outcome, using `data-model.md` `OperationRecord.outcome` and `OperationRecord.decidedAtHead`, with tests in `packages/server-core/test/operation-pipeline.test.ts` (FR-021, FR-022, FR-023, FR-024, FR-025, FR-027, FR-039).
- [x] T087 [US1] Add commit preconditions to `packages/server-core/src/operation-pipeline.ts`: every commit carries `expect`, `precondition-failed` re-reads facts and decides again, and 3 consecutive failures yield `retry-later`, with tests in `packages/server-core/test/commit-preconditions.test.ts` (FR-124).
- [x] T088 [US1] Implement plain-file steps in `packages/server-core/src/plain-files.ts`: group application, temporary names for swaps, `waiting`, retries from the timer, the `disk-changed` failure cause, the release through `data-model.md` `PendingPlainChange.preservedDiskHashes`, the rewrite of a missing file even beside a held finding, displaced bytes kept until checked, and the owner alert, using `data-model.md` `PendingPlainChange.action` and `PendingPlainChange.state`, with tests in `packages/server-core/test/plain-files.test.ts` (FR-027, FR-137, FR-141, FR-142).
- [x] T089 [US1] Implement startup steps 1, 3, 4 and 6 of `specs/001-sync-protocol/contracts/machine-interface.md` section 4.3 in `packages/server-core/src/startup.ts`: load state, finish pending plain files before sync resumes, keep a vault with an unfinished step closed with `sync-unavailable` naming `plain-file-pending` while other vaults continue, commit the restart gap and accept requests, with tests in `packages/server-core/test/startup.test.ts` (FR-027, FR-115, FR-135).
- [x] T090 [US1] Implement upload handling in `packages/server-core/src/transfer.ts`: Table R checks 1 to 6 for transfer requests, `open-upload`, `put-chunk`, per-chunk and assembled hash verification, using `data-model.md` `UploadSession.received`, with tests in `packages/server-core/test/transfer-upload.test.ts` (FR-095, FR-097).

### Device queue and push

- [x] T091 [US1] Implement change recording in `packages/device-core/src/queue/record.ts`: read bytes with `vault-read`, capturing `data-model.md` `QueueItem.base` and `QueueItem.derivedFromHash` in that step, hash exactly those bytes with `hash-content`, stage them under that hash before recording, generate operation IDs from `env.random`, freeze `data-model.md` `QueueItem.kind`, `QueueItem.target`, `QueueItem.base` and `QueueItem.contentHash`, run one recording per file, keep events that arrive during it in an ordered in-memory list and process them in order after the queue item commits or the recording ends with no change, rediscover a file's state from the startup scan after a crash with no delete inferred, turn renames into `move` and `folder-move` operations, create deletes only from a real delete event with the file absent, a live binding or a queued create whose file is at that path after its queued moves, and no open intent that vacates the path (a `remove`, `remove-held` or `move` intent, a `write` intent that changes the path, or any source or temporary step of a `group-move`, including a `waiting` or resumed group), keep a delete event at a vacated or newly filled path until its step settles, update `data-model.md` `Binding.path` in the commit that records a user's move, target a queued create as a later operation does, record a missing item for an unexplained absence, send no placeholder and create nothing when selective-sync rules change, with tests in `packages/device-core/test/queue-record.test.ts` (FR-019, FR-020, FR-045, FR-046, FR-119, FR-130, FR-136, FR-143, FR-144).
- [x] T092 [US1] Implement queue ordering and base resolution in `packages/device-core/src/queue/base-resolution.ts`: record order, one operation in flight per file, the rules that decide whether a previous outcome may become the base, and the target and base a delete takes from its queued create's `committed` outcome, using `data-model.md` `QueueItem.position`, `QueueItem.derivedFromHash` and `QueueItem.derivedFromPath`, with tests in `packages/device-core/test/queue-base-resolution.test.ts` (FR-026, FR-143).
- [x] T093 [US1] Implement sending in `packages/device-core/src/push/send.ts`: commit `data-model.md` `DeviceSyncState.counter` and `DeviceSyncState.outstanding` before each send, keep one sequenced request outstanding, fill the device report in every request, and retry with the same operation IDs after no response, including after a restart, with tests in `packages/device-core/test/push-send.test.ts` (FR-014, FR-043, FR-058, FR-104).
- [x] T094 [US1] Implement outcome handling in `packages/device-core/src/push/outcomes.ts`: the four-part acknowledgement test, one atomic clear that also raises `data-model.md` `DeviceSyncState.seen`, the Table O device actions, blocked items for `path-collision`, `path-rejected` and `not-representable`, and clearing a queued delete with its rejected create, blocked item and staged content while a deferred outcome keeps it queued, with tests in `packages/device-core/test/push-outcomes.test.ts` proving no timeout, closed connection, rejection, hint or pull entry clears an edit (FR-040, FR-041, FR-042, FR-044, FR-143).
- [x] T095 [US1] Implement rejection handling in `packages/device-core/src/rejections.ts`: match responses by `requestCounter` and apply the reaction table in `specs/001-sync-protocol/contracts/machine-interface.md` section 5.4, keeping files and queue, with tests in `packages/device-core/test/rejections.test.ts` (FR-014, FR-016).
- [x] T096 [US1] Implement content upload in `packages/device-core/src/push/upload.ts`: upload what `content-missing` names through the transfer effect, reading each chunk from the frozen bytes with `read-staged` and computing its hash with `hash-content`, then retry the same operation ID, with tests in `packages/device-core/test/push-upload.test.ts` (FR-025, FR-097, FR-136).

### Pull path (every scenario ends with all devices converged)

- [x] T097 [US1] Implement pull serving in `packages/server-core/src/pull.ts`: flushed entries only, in sequence order, page bounds, `remainingBeforePage` from store counts and never by subtraction, folder-move continuation with no cursor inside an entry, and no limit on files or entries, with tests in `packages/server-core/test/pull.test.ts` (FR-009, FR-047, FR-054, FR-055).
- [x] T098 [US1] Add download serving to `packages/server-core/src/transfer.ts`: read by content hash, by retained revision and by a file's current revision, in byte ranges, with tests in `packages/server-core/test/transfer-download.test.ts` (FR-051, FR-101).
- [x] T099 [US1] Emit a hint after each committed journal entry from `packages/server-core/src/operation-pipeline.ts`, carrying only the vault, epoch and head sequence, with tests in `packages/server-core/test/hints.test.ts` (FR-102).
- [x] T100 [US1] Implement page handling in `packages/device-core/src/pull/pages.ts`: commit `data-model.md` `DeviceSyncState.seen` before applying anything, accept a page only when its start equals `data-model.md` `DeviceSyncState.cursor`, discard others, reconcile on a differing history check or a head below the seen position, and save the cursor at the end of a fully processed page, with tests in `packages/device-core/test/pull-pages.test.ts` (FR-013, FR-048, FR-049).
- [x] T101 [US1] Implement the intent lifecycle in `packages/device-core/src/pull/intents.ts`: commit the intent with `data-model.md` `Binding.pending` and leave `Binding.base` and `Binding.baseHash` unchanged, set `VaultIntent.started`, apply against `VaultIntent.expectedSource` and `VaultIntent.expectedTarget`, then move the pending values into the binding, decide a `move` whose source is absent under FR-144, with crash and replay tests in `packages/device-core/test/pull-intents.test.ts` (FR-050, FR-052, FR-144).
- [x] T102 [US1] Implement rules 0 to 4 of `specs/001-sync-protocol/contracts/machine-interface.md` section 5.5 in `packages/device-core/src/pull/apply-entry.ts`: wait while the entry's file has a recording in progress or unprocessed events, skip entries already applied using `data-model.md` `Binding.appliedSeq` and `Binding.lastAck`, record differing local content first, keep unacknowledged content and mark `Binding.needsCurrent`, and protect content newer than `Binding.heldContentSeq`, with tests in `packages/device-core/test/pull-apply-entry.test.ts` (FR-049, FR-050, FR-052, FR-136).
- [x] T103 [US1] Implement rules 5 to 8, including 6a and 6b, of `specs/001-sync-protocol/contracts/machine-interface.md` section 5.5 in `packages/device-core/src/pull/apply-entry.ts`: quarantine, exclusion and placeholder using the selective-sync rules read through `read-capabilities`, a blocking local ancestor or descendant, a `remove` intent for a delete entry and a `move` intent for a path-only entry, one `write` intent for a change of path and content, each checked against the expected hash, download verified with `hash-content` before the staging commit, 3 attempts, then the current revision, then a blocked item, with tests in `packages/device-core/test/pull-apply-content.test.ts` (FR-049, FR-050, FR-052, FR-053, FR-136).
- [x] T104 [US1] Implement fetching files marked `Binding.needsCurrent` (`data-model.md`) in `packages/device-core/src/pull/fetch-current.ts`, once no unacknowledged edit or local obstacle remains, clearing any blocked item, with tests in `packages/device-core/test/pull-fetch-current.test.ts` (FR-049, FR-051).
- [x] T105 [US1] Implement folder-move delivery in `packages/device-core/src/pull/folder-move.ts`: receive every member across continuation pages, write one group intent, apply it in order, and advance the cursor only after the last member, with tests in `packages/device-core/test/pull-folder-move.test.ts` (FR-054).
- [x] T106 [US1] Implement pull triggers in `packages/device-core/src/timers.ts`: start, regained network, return to the app, finished push, a page stating more entries remain, and every 270,000 ms of active time, restarting when a pull is sent and stopping while suspended, with tests in `packages/device-core/test/timers.test.ts` (FR-057).
- [x] T107 [US1] Handle the `hint` input in `packages/device-core/src/pull/hints.ts`: mark a pull as due and change no file, queue, cursor or epoch, with tests in `packages/device-core/test/pull-hints.test.ts` (FR-103).
- [x] T108 [US1] Implement the idle action order in `packages/device-core/src/next-action.ts` and wire recording, sending, outcomes, rejections, upload and every pull module into `packages/device-core/src/machine.ts`, so a push retry always precedes any pull, with tests in `packages/device-core/test/next-action.test.ts` (FR-043).
- [x] T109 [US1] Wire the request pipeline, operation pipeline, pull serving, transfers, plain-file steps and startup into `packages/server-core/src/machine.ts`, with an end-to-end push and pull test through the machine in `packages/server-core/test/machine-wiring.test.ts` (FR-124).

### Scenario tests

- [x] T110 [US1] Write scenario tests SP-001 to SP-006, SP-008, SP-009 (accepted push, lost acknowledgements and retries) in `packages/scenarios/test/us01-push-and-ack.test.ts`.
- [x] T111 [US1] Write scenario tests SP-010 to SP-024 (server crash at each write step of a content change, delete, move, folder move and multi-operation push) in `packages/scenarios/test/us01-push-and-ack.test.ts`.
- [x] T112 [US1] Write scenario tests SP-025 to SP-033 (device crash at each step, and when an edit must stay queued) in `packages/scenarios/test/us01-push-and-ack.test.ts`.
- [x] T113 [US1] Write scenario tests SP-034 to SP-040 (duplicate and reordered messages, queue ordering, what may never be pushed) in `packages/scenarios/test/us01-push-and-ack.test.ts`.
- [x] T114 [US1] Checkpoint for User Story 1: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes, with three scenarios of this file still deferred: SP-006 and SP-007 to T164, and SP-002 to T183. FR-039 has no scenario coverage until SP-002 lands.

---

## Phase 4: User Story 2 - Every device receives every change, in order (Priority: P1)

**Goal**: A device that has been away catches up from where it left off, even if the connection keeps dropping, and never overwrites work it has not yet synced.

**Independent Test**: Commit a scripted journal on the server, drive one device through interrupted, duplicated and paginated pulls, and compare its final state with the server. Depends on User Story 1, which builds the pull path.

### Server

- [x] T115 [US2] Add the `scenario` job to `.github/workflows/ci.yml`, running the scenario test files declared so far on the Node versions in `specs/001-sync-protocol/contracts/repo-checks.md` section 6, without `repo-checks trace` until every scenario is declared.
- [x] T116 [US2] Implement `timer` lane work in `packages/server-core/src/timer-work.ts`: `run-retention` within the compaction limits, the retry of pending plain-file changes with a repeated owner alert, and `schedule-timer`, with tests in `packages/server-core/test/timer-work.test.ts` (FR-012, FR-027).

### Scenario tests

- [x] T117 [US2] Write scenario tests SP-041 to SP-046 (ordered pages, resume, duplicate and out-of-place pages) in `packages/scenarios/test/us02-pull.test.ts`.
- [x] T118 [US2] Write scenario tests SP-047, SP-052, SP-053 (failed downloads, quarantine and own entries) in `packages/scenarios/test/us02-pull.test.ts`.
- [x] T119 [US2] Write scenario tests SP-054, SP-055, SP-056, SP-058, SP-060 (folder-move paging, compaction, progress and pull triggers) in `packages/scenarios/test/us02-pull.test.ts`.
- [x] T120 [US2] Checkpoint for User Story 2: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js` must all exit 0, with six scenarios of `packages/scenarios/test/us02-pull.test.ts` still deferred: four to T137 and two to T164.

---

## Phase 5: User Story 3 - Concurrent changes never lose anyone's work (Priority: P1)

**Goal**: Two devices change the same note while out of touch. Whatever order their changes reach the server, both versions survive, and a conflict appears only when the two versions really differ.

**Independent Test**: Script two devices making concurrent edits and deletes in both arrival orders, then assert that every version is reachable and that no delete was applied from a stale base. Depends on User Stories 1 and 2.

### Server

- [x] T121 [P] [US3] Implement Table M as `decideMerge` in `packages/server-core/src/decide/merge.ts`, with a first-match test for every row in `packages/server-core/test/decide-merge.test.ts` (FR-029).
- [x] T122 [P] [US3] Implement the conflict-copy decision in `packages/server-core/src/decide/conflict-copy.ts`, including `base-unknown`, content already current, and an existing live copy holding the same hash, with tests in `packages/server-core/test/decide-conflict-copy.test.ts` (FR-030).
- [x] T123 [US3] Add the merge path to `packages/server-core/src/operation-pipeline.ts`: Table M rows 1 to 3, then the content-held check, then validation in row 4, then one commit of the device-version and merged revisions using `data-model.md` `Revision.role` and `JournalEntry.autoMerged`, with tests in `packages/server-core/test/operation-merge.test.ts` (FR-029).
- [x] T124 [US3] Add the conflict-copy path to `packages/server-core/src/operation-pipeline.ts`: read all 16 `ConflictCopyPathPolicy` candidates in one read and use the first free one, answer `retry-later` with an owner alert when none is free, create a new file with `data-model.md` `File.conflictCopyOf` set, keep the original's current revision, and revive a deleted file at a conflict-copy path when Table E row 2 requires it, with tests in `packages/server-core/test/operation-conflict-copy.test.ts` (FR-030, FR-133).
- [x] T125 [US3] Add the delete paths to `packages/server-core/src/operation-pipeline.ts`: `consult-guard` for Table D row 4, `delete-held` with a `data-model.md` `DeleteHold.holdId` record, and `delete-stale` with a conflict-note entry that changes no file, with tests in `packages/server-core/test/operation-delete.test.ts` (FR-034, FR-036).
- [x] T126 [US3] Implement owner hold decisions and file restores in `packages/server-core/src/owner-actions.ts`: Accept rechecks Table D rows 1 to 3 at that moment, Restore journals a hold-resolved entry, Decide later never times out, a stale Accept writes a conflict note naming the hold through `data-model.md` `JournalEntry.holdId`, `data-model.md` `DeleteHold.state` follows section 5.5, and timeline or recycle-bin restores add new revisions under the same epoch, with tests in `packages/server-core/test/owner-actions.test.ts` (FR-011, FR-037, FR-078).
- [x] T127 [US3] Implement server-origin changes in `packages/server-core/src/server-origin.ts`: disk watcher, web and API changes enter the same decision tables with server-generated operation IDs, a disk revision uses `data-model.md` `File.lastAppliedRevision` as its base, a web or API change naming no base is refused, a disk-watcher change consults `consult-disk-guard` as a batch of one, a disappearing file creates no delete, a stale server-origin edit commits a conflict copy in the same step, and any commit preserving displaced disk content, including an `already-present` decision naming an existing copy, adds to `data-model.md` `PendingPlainChange.preservedDiskHashes` on the path's unapplied changes, with tests in `packages/server-core/test/server-origin.test.ts` (FR-038, FR-132, FR-133, FR-137).

### Startup disk check

- [x] T128 [US3] Add startup step 5 of `specs/001-sync-protocol/contracts/machine-interface.md` section 4.3 to `packages/server-core/src/startup.ts`: run `disk-check` for every vault, offer the findings that would create revisions as one batch through `consult-disk-guard`, with a batch ID derived from the sorted finding IDs, commit them through the server-origin pipeline when the guard answers apply, otherwise retain their bytes and record them through `data-model.md` `DiskFindingRecord.state` as `held` with `DiskFindingRecord.baseRevision` and alert the owner, and record every other `data-model.md` `DiskFindingRecord.category` as `flagged` with no revision, with tests in `packages/server-core/test/startup-disk-check.test.ts` (FR-038, FR-132).
- [x] T129 [US3] Add the finding lifecycle to `packages/server-core/src/startup.ts`: end an open record as `resolved` when the disk matches the journal again, give a returning difference the next `data-model.md` `DiskFindingRecord.occurrence`, and put a restored old copy back in the order retain content, commit the `flagged` record, add the hash to the path's unapplied changes and add a change ordered by `data-model.md` `PendingPlainChange.ordinal` only when none exists, carrying that hash, then `apply-plain-file`, repeating the put-back for a finding equal to an open record, with a crash case between the commit and the write in `packages/server-core/test/startup-disk-lifecycle.test.ts` (FR-139, FR-140).
- [x] T130 [US3] Add the "Use the disk version" owner action, for one finding or every held finding, to `packages/server-core/src/owner-actions.ts`: enter the recorded content into the server-origin pipeline on `data-model.md` `DiskFindingRecord.baseRevision`, one per lane input, set `data-model.md` `DiskFindingRecord.state` to `applied` in the same commit, and refuse an unusable finding with `data-model.md` `DiskFindingRecord.unavailableReason`, with tests in `packages/server-core/test/owner-disk-findings.test.ts` (FR-132, FR-137, FR-139).

### Device

- [x] T131 [US3] Implement stale resolution in `packages/device-core/src/push/stale-rounds.ts`: read the frozen device version with `read-staged`, fetch base and current content, call the merge effect, validate, push a merge, fall back to a conflict copy for each listed cause, count rounds in `data-model.md` `QueueItem.staleRounds`, and push an edit when `stale` names a delete, with tests in `packages/device-core/test/push-stale-rounds.test.ts` (FR-035).
- [x] T132 [US3] Extend `packages/device-core/src/push/outcomes.ts` for `merged`, `conflict-copy`, `revived`, `already-present`, `delete-held` and `delete-stale`: keep local content changed since the merge input was read, send later edits of copied content to the copy file, record a missing item with the hold ID, retarget a queued delete to the copy file after `conflict-copy`, and clear it after `already-present`, with tests in `packages/device-core/test/push-resolution-outcomes.test.ts` (FR-029, FR-030, FR-041, FR-119, FR-143).
- [x] T133 [US3] Implement rules 1a, 1b and 1c of `specs/001-sync-protocol/contracts/machine-interface.md` section 5.5 in `packages/device-core/src/pull/apply-entry.ts`: a hold-resolved entry or a conflict note naming a hold clears the missing item and marks the file for download, and any other conflict note changes no file, with tests in `packages/device-core/test/pull-holds.test.ts` (FR-036, FR-037, FR-119).

### Scenario tests

- [x] T134 [US3] Write scenario tests SP-061 to SP-074 (stale edits, merge rounds and conflict copies) in `packages/scenarios/test/us03-concurrent-changes.test.ts`.
- [x] T135 [US3] Write scenario tests SP-075 to SP-087 (concurrent creates, deletes and held deletes) in `packages/scenarios/test/us03-concurrent-changes.test.ts`.
- [x] T136 [US3] Write scenario tests SP-088 to SP-091 (server-origin changes and file restore) in `packages/scenarios/test/us03-concurrent-changes.test.ts`.
- [x] T137 [US3] Write scenario tests SP-048 to SP-051 (pulls over local edits that later need a merge or revival, and a reverted local edit) in `packages/scenarios/test/us02-pull.test.ts`.
- [x] T138 [US3] Checkpoint for User Story 3: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 6: User Story 4 - Moves and folder renames keep a file's identity (Priority: P1)

**Goal**: A folder rename of 2,000 notes lands as one action, a concurrent edit lands in the moved file, and nothing looks like a delete.

**Independent Test**: Script moves, folder moves, edits and deletes in every arrival order, and check file IDs, paths, content and that the delete guard is never consulted. Depends on User Stories 1 to 3.

### Server

- [x] T139 [US4] Complete move handling in `packages/server-core/src/operation-pipeline.ts`: `move-stale` naming the current path, `already-present`, `path-collision`, spelling-only moves, and Table V row 2a routed through Table D and the delete guard, with tests in `packages/server-core/test/operation-move.test.ts` (FR-006, FR-032, FR-034).
- [x] T140 [US4] Complete folder-move handling in `packages/server-core/src/operation-pipeline.ts`: skipped members in the result, collisions naming the paths, and no delete-guard call on any path, with tests in `packages/server-core/test/operation-folder-move.test.ts` (FR-033).

### Device

- [x] T141 [US4] Extend `packages/device-core/src/queue/record.ts` so a user's move out of the synced set becomes a delete marked through `data-model.md` `QueueItem.movedOutOfSyncedSet`, and a folder move rejected under FR-033 is resent as explicit deletes, with tests in `packages/device-core/test/queue-move-out.test.ts` (FR-033, FR-044, FR-045).
- [x] T142 [US4] Extend `packages/device-core/src/push/outcomes.ts` for `move-stale`: move the local file to the server's path in the same atomic local step and tell the user, with tests in `packages/device-core/test/push-move-outcomes.test.ts` (FR-032, FR-041).
- [x] T143 [US4] Implement rule 2a of `specs/001-sync-protocol/contracts/machine-interface.md` section 5.5 and carrying content along a move in `packages/device-core/src/pull/apply-entry.ts`: unsynced content at a move's target is recorded as a create before the move, and an unacknowledged edit follows its file to the new path, with tests in `packages/device-core/test/pull-moves.test.ts` (FR-050).
- [x] T144 [US4] Extend `packages/device-core/src/pull/folder-move.ts`: order members so each target is vacated first, send cycles and ancestor or descendant members through temporary paths outside the vault named from the sequence and member index, keep each moved source vacated so its delete echo queues no delete, and resume a crash from the recorded step using `data-model.md` `VaultIntent.action`, with tests in `packages/device-core/test/pull-folder-move-order.test.ts` (FR-033, FR-054, FR-130).
- [x] T145 [US4] Implement waiting groups in `packages/device-core/src/pull/folder-move.ts`: deferred members wait in a group intent with `data-model.md` `VaultIntent.waiting` set, retries refresh each member's expected source from its binding, and a member with unacknowledged content never moves to a temporary path, and a member whose file is absent leaves the group once its step settles, a kept delete event becoming a real delete and no event becoming a missing item, with tests in `packages/device-core/test/pull-waiting-groups.test.ts` (FR-033, FR-054, FR-144).

### Scenario tests

- [x] T146 [US4] Write scenario tests SP-092 to SP-101 (single moves against concurrent edits, moves and deletes) in `packages/scenarios/test/us04-moves.test.ts`.
- [x] T147 [US4] Write scenario tests SP-102 to SP-112 (folder moves as one operation, with skipped members and collisions) in `packages/scenarios/test/us04-moves.test.ts`.
- [x] T148 [US4] Write scenario tests SP-113 to SP-115 (moves applied over local work, and moves out of the synced set) in `packages/scenarios/test/us04-moves.test.ts`.
- [x] T149 [US4] Checkpoint for User Story 4: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 7: User Story 5 - A new or recovered device can never win against the server (Priority: P1)

**Goal**: A restored, wiped or cloned device keeps everything it has, takes nothing from anyone else, and no file is deleted on either side.

**Independent Test**: Put a device into each lost, rolled-back and cloned state, run the cold-start reconcile, and check that the union of content is preserved and that no delete or move was created. Depends on User Stories 1 to 4.

### Server

- [x] T150 [US5] Implement Table K as `decideOffer` in `packages/server-core/src/decide/offer.ts`, with a first-match test for every row in `packages/server-core/test/decide-offer.test.ts` (FR-069).
- [x] T151 [US5] Implement cold-start begin in `packages/server-core/src/cold-start.ts`: issue a lineage, mark the previous one superseded through `data-model.md` `LineageRecord.status`, clear the counter and declared cursor, repeat by `data-model.md` `ColdStartRecord.coldStartId`, set `DeviceRecord.reconcileOpen`, commit then `bind-lineage` then send, and alert the owner when a begin naming no lineage replaces an active one, with tests in `packages/server-core/test/cold-start-begin.test.ts` (FR-060, FR-062, FR-064, FR-117, FR-120).
- [x] T152 [US5] Implement manifest serving in `packages/server-core/src/cold-start.ts`: every page describes one snapshot position and states the total, and an unavailable snapshot answers `snapshot-expired`, with tests in `packages/server-core/test/cold-start-manifest.test.ts` (FR-075, FR-121).
- [x] T153 [US5] Implement reconcile offers in `packages/server-core/src/cold-start.ts`: decide each with Table K and answer with `OfferResponse`, count a history match only when the content is still held, record the retention pin for `matched-history` in the same commit, and never create a second copy for a repeated offer, with tests in `packages/server-core/test/cold-start-offer.test.ts` (FR-067, FR-069, FR-073).

### Reconcile transfers

- [x] T154 [US5] Extend `packages/server-core/src/transfer.ts` for transfers during a reconcile: a cold-start ID is valid only when `data-model.md` `ColdStartRecord.deviceId` and `ColdStartRecord.lineage` match the request and the device's current lineage, a valid ID skips checks 4b and 5, and any other ID is evaluated as if absent, with tests in `packages/server-core/test/transfer-cold-start.test.ts` (FR-095).

### Device

- [x] T155 [US5] Implement entry into a reconcile in `packages/device-core/src/cold-start/triggers.ts`: detect lost or mismatched stores by `DeviceSyncState.storeStamp` (`data-model.md`), start on each listed trigger, freeze queued content into `data-model.md` `ColdStartProgress.frozenOffers` marked through `QueueItem.fromQueuedOperation`, discard queued deletes and moves unsent, and remove every `waiting` intent when the cold-start ID is recorded, with tests in `packages/device-core/test/cold-start-triggers.test.ts` (FR-063, FR-065, FR-068).
- [x] T156 [US5] Implement the reconcile sequence in `packages/device-core/src/cold-start/reconcile.ts`: begin, read every manifest page, bind matching local files with no transfer, download what is missing, record exclusions, placeholders, quarantines and blocked items, and delete nothing on either side, using `data-model.md` `ColdStartProgress.manifestPage`, with tests in `packages/device-core/test/cold-start-reconcile.test.ts` (FR-066, FR-070).
- [x] T157 [US5] Implement offering in `packages/device-core/src/cold-start/offers.ts`: offer every differing local file, frozen queue content and any held item whose `data-model.md` `HeldItem.epoch` is not the epoch this reconcile began under, confirm the file's hash immediately before replacing or writing it, and resume from `data-model.md` `ColdStartProgress.decidedOffers`, with tests in `packages/device-core/test/cold-start-offers.test.ts` (FR-066, FR-068, FR-071, FR-073, FR-085, FR-138).
- [x] T158 [US5] Implement held items in `packages/device-core/src/cold-start/held-items.ts`: keep and report the file, never send or delete it automatically, and treat changed content as a new local file, recording the deciding epoch in `data-model.md` `HeldItem.epoch` and using `data-model.md` `HeldItem.contentHash`, with tests in `packages/device-core/test/cold-start-held-items.test.ts` (FR-074).
- [x] T159 [US5] Implement the finish step in `packages/device-core/src/cold-start/finish.ts`: one atomic commit of epoch, lineage, snapshot cursor, seen position and all bindings, setting `data-model.md` `DeviceSyncState.firstPullPending`, a pull before any other sequenced request, and a restart that keeps every local file when the epoch changes or the snapshot has expired, with tests in `packages/device-core/test/cold-start-finish.test.ts` (FR-072, FR-075, FR-120, FR-121).
- [x] T160 [US5] Extend `packages/device-core/src/rejections.ts` with the reconcile, stop and wait reactions for every Table R rejection, including `identity-conflict` with reason `unverified-value` naming no lineage, with tests in `packages/device-core/test/rejections-recovery.test.ts` (FR-016, FR-056, FR-060, FR-065).

### Scenario tests

- [x] T161 [US5] Write scenario tests SP-116 to SP-125 (detecting lost, rolled-back and cloned state) in `packages/scenarios/test/us05-recovered-devices.test.ts`.
- [x] T162 [US5] Write scenario tests SP-126 to SP-136 (reconcile by hash) in `packages/scenarios/test/us05-recovered-devices.test.ts`.
- [x] T163 [US5] Write scenario tests SP-137 to SP-151 (queued work during recovery and interrupted recovery) in `packages/scenarios/test/us05-recovered-devices.test.ts`.
- [x] T164 [US5] Add the scenarios deferred from earlier stories because they need the reconcile built here: SP-006 and SP-007 in `packages/scenarios/test/us01-push-and-ack.test.ts`, and SP-057 and SP-059 in `packages/scenarios/test/us02-pull.test.ts`.
- [x] T165 [US5] Checkpoint for User Story 5: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 8: User Story 6 - A restored server is noticed before it can do harm (Priority: P1)

**Goal**: When the owner restores the server from a backup, devices that are ahead of it notice at once, nothing is silently skipped or overwritten, and everyone's newer work comes back.

**Independent Test**: Roll the simulated server back with and without restore evidence, then check that each device is rejected, reconciles and preserves its content. Depends on User Story 5, because recovery runs through the cold-start reconcile.

### Server

- [x] T166 [US6] Add startup steps 2 and 2a of `specs/001-sync-protocol/contracts/machine-interface.md` section 4.3 to `packages/server-core/src/startup.ts`: restore evidence, a new epoch before any request, tokens suspended, a replaced secret, and crash-safe acceptance through `data-model.md` `ServerMeta.evidenceAcceptPending`, `ServerMeta.secretGeneration`, `ServerMeta.secretReplaced` and `EpochRecord.cause`, with tests in `packages/server-core/test/startup-epoch.test.ts` (FR-077, FR-078, FR-082, FR-116).
- [x] T167 [US6] Implement sync holds in `packages/server-core/src/sync-hold.ts`: a durable hold that survives restart, no sequence assigned while held, `sync-unavailable` naming `data-model.md` `SyncHold.reason`, the lane rules while held, and steps 2 to 5 before leaving any hold, with tests in `packages/server-core/test/sync-hold.test.ts` (FR-080, FR-131).
- [x] T168 [US6] Wire history and authenticity checks into `packages/server-core/src/request-pipeline.ts`: check 4a rejects for that device alone, check 4b alerts the owner and begins `restore-suspected` recording `data-model.md` `SyncHold.evidenceEpochs`, and values that fail check 4a after a replaced secret are answered as Table R's note requires, with tests in `packages/server-core/test/request-history-checks.test.ts` (FR-010, FR-076, FR-079, FR-080).
- [x] T169 [US6] Add confirm restore to `packages/server-core/src/owner-actions.ts`: assign a never-used epoch with `data-model.md` `ServerMeta.evidenceAcceptPending` set in the same commit, run `accept-journal` and clear the flag, record evidence epochs as earlier, end the hold and suspend tokens through `data-model.md` `ServerMeta.devicesSuspendedSince`, with tests in `packages/server-core/test/owner-confirm-restore.test.ts` (FR-077, FR-081, FR-083, FR-116).
- [x] T170 [US6] Add confirm device list to `packages/server-core/src/owner-actions.ts`: clear `data-model.md` `ServerMeta.devicesSuspendedSince` and assign no epoch, with tests in `packages/server-core/test/owner-confirm-devices.test.ts` (FR-083).
- [x] T171 [US6] Add adopt a volume to `packages/server-core/src/owner-actions.ts`: run the durable `adopt-volume` effect, end the volume hold, clear a durable `wrong-volume` hold at startup when `startup-check` no longer reports it, and run startup steps 2 to 5, so a journal behind the evidence gets a new epoch and suspended tokens before any request is accepted, with tests in `packages/server-core/test/owner-adopt-volume.test.ts` (FR-077, FR-083, FR-131).
- [x] T172 [US6] Add rollback and `rebuild-journal` simulation to `packages/server-core/src/testing/in-memory-server-store.ts` and `packages/server-core/src/testing/scripted-restore-evidence.ts`: restore an older durable snapshot, make sync unavailable while the rebuild runs, and end with a new epoch, with tests in `packages/server-core/test/rollback-simulation.test.ts` (FR-084).

### Device

- [x] T173 [US6] Extend `packages/device-core/src/cold-start/offers.ts` so content acknowledged before a rollback that the server no longer holds is offered and becomes reachable again, with tests in `packages/device-core/test/rollback-recovery.test.ts` (FR-085).

### Scenario tests

- [x] T174 [US6] Write scenario tests SP-152 to SP-159 (epoch on every message, startup detection and suspension) in `packages/scenarios/test/us06-restored-server.test.ts`.
- [x] T175 [US6] Write scenario tests SP-160 to SP-166 (history checks and the restore-suspected hold) in `packages/scenarios/test/us06-restored-server.test.ts`.
- [x] T176 [US6] Write scenario tests SP-167 to SP-172 (rebuild, rollback recovery, identifiers and wrong volume) in `packages/scenarios/test/us06-restored-server.test.ts`.
- [ ] T177 [US6] Checkpoint for User Story 6: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js packages/scenarios/dist/test/us06-restored-server.test.js packages/scenarios/dist/test/us06-restored-server-b.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 9: User Story 10 - The protocol is proven by a deterministic simulation (Priority: P1)

**Goal**: Any data-safety regression in the sync core fails with a seed that replays the exact failure.

**Independent Test**: Run the kernel with fixed seeds, inject each fault type, crash at each boundary, and confirm that runs are deterministic and replayable. Planted faults and the full 1,000-seed run are in the final proof phase. Depends on User Stories 1 to 6, whose behaviour the workload exercises.

### Fault injection

- [x] T178 [US10] Implement the fault registry and extension points in `packages/sim-kernel/src/faults/registry.ts`: `FaultRegistration`, one `fault:<id>` random stream per type, and a registered but disabled fault that changes nothing, with tests in `packages/sim-kernel/test/fault-registry.test.ts` (FR-114).
- [x] T179 [P] [US10] Implement fault types `message-loss`, `message-duplicate`, `message-reorder`, `message-delay` and `partition` in `packages/sim-kernel/src/faults/network-faults.ts`, with tests in `packages/sim-kernel/test/faults-network.test.ts` (FR-110).
- [x] T180 [P] [US10] Implement fault types `server-crash` and `device-crash` in `packages/sim-kernel/src/faults/crash-faults.ts`, with tests in `packages/sim-kernel/test/faults-crash.test.ts` (FR-110).
- [x] T181 [P] [US10] Implement fault type `clock-skew` (offsets of plus and minus 10 years and clocks running backwards) in `packages/sim-kernel/src/faults/clock-skew.ts`, with tests in `packages/sim-kernel/test/faults-clock-skew.test.ts` (FR-008, FR-110).
- [x] T182 [P] [US10] Implement fault types `restore-older-journal`, `rebuild-journal`, `secret-loss` and `restart-gap-collide` in `packages/sim-kernel/src/faults/restore-faults.ts`, with tests in `packages/sim-kernel/test/faults-restore.test.ts` (FR-110).
- [x] T183 [P] [US10] Implement fault types `device-state-loss`, `device-clone`, `flush-delay` and `live-connection-down` in `packages/sim-kernel/src/faults/device-faults.ts`, with tests in `packages/sim-kernel/test/faults-device.test.ts` (FR-110). Then add SP-002 to `packages/scenarios/test/us01-push-and-ack.test.ts`, deferred from US1 because it needs the `flush-delay` fault.

### Random runs

- [x] T184 [US10] Implement the model doubles for random runs in `packages/sim-kernel/src/models/line-merge.ts`, `packages/sim-kernel/src/models/threshold-guard.ts` and `packages/sim-kernel/src/models/retention-model.ts`, and run the matching conformance kits against them in `packages/sim-kernel/test/models-conformance.test.ts`.
- [x] T185 [US10] Implement the random workload and the profiles `mixed`, `crash-heavy`, `recovery`, `restore` and `high-sequence` selected by `seed % 10` in `packages/sim-kernel/src/workload.ts` and `packages/sim-kernel/src/profiles.ts`, reserving seeds ending in 9 for the `mixed-version` profile that T234 adds, covering 3 devices with about 60 user actions each and contended paths, with tests in `packages/sim-kernel/test/workload.test.ts`.
- [x] T186 [US10] Complete `runSeed` in `packages/sim-kernel/src/run.ts`: setup, chaos, heal, settle, assert, the twin run for INV-9 on every random and scripted run, the `no-quiescence` failure after 50,000 steps of a random run, and the terminal check for runs that end in the `sequence-exhausted` hold, with tests in `packages/sim-kernel/test/run-seed.test.ts` (FR-111, FR-112).
- [x] T187 [US10] Implement the coverage floor in `packages/sim-kernel/src/coverage.ts`: at least 5 occurrences of every row of Tables E, M, C, V, B, D and K, every Table O outcome, every Table R check and skip rule, and every fault and operation pair, asserting exactly the reachable table, row and origin combinations in `specs/001-sync-protocol/contracts/simulation-kernel.md` section 9, with tests in `packages/sim-kernel/test/coverage.test.ts`.

### Crash matrix, replay and command line

- [x] T188 [US10] Implement `runCrashMatrix` in `packages/sim-kernel/src/crash-matrix.ts`: discover boundaries by dry run, cross operations with server crash points S1 to S11 and startup crash points B1 to B4, and cover transfers, lineage, leaving a hold, other server commits, the crash between a confirm-restore commit and `accept-journal`, and the commit recheck, with tests in `packages/sim-kernel/test/crash-matrix-server.test.ts` (FR-110).
- [x] T189 [US10] Extend `packages/sim-kernel/src/crash-matrix.ts` with device crash points D1 to D6, pull crash points P1 to P4 and cold-start crash points C1 to C6, a second crash at every recovery step, and failure on an unfiltered run when a catalogue ID is never reached, with tests in `packages/sim-kernel/test/crash-matrix-device.test.ts` (FR-110).
- [x] T190 [US10] Implement `replay`, `FailureFingerprint` and decision logs labelled by protocol meaning in `packages/sim-kernel/src/replay.ts`, and run `packages/sim-kernel/regressions/seeds.json` and `packages/sim-kernel/regressions/schedules/` on top of the budget, with tests in `packages/sim-kernel/test/replay.test.ts` (FR-112).
- [x] T191 [US10] Implement the `sim run`, `sim run --partial`, `sim replay`, `sim matrix`, `sim matrix --groups` and `sim golden --check` commands in `packages/sim-kernel/src/cli.ts` and the worker pool in `packages/sim-kernel/src/worker.ts`, reading `packages/sim-kernel/seed-budget.json`, failing with exit 2 below the budget, skipping and listing seeds whose profile does not exist yet under `--partial`, and writing `sim-report.json` with a source digest and per-seed times, with tests in `packages/sim-kernel/test/cli.test.ts` (FR-113).
- [x] T192 [US10] Add the `simulation` job to `.github/workflows/ci.yml`, running `sim run --partial` and `sim matrix --groups S,B,D,P,C` on Node 24.22.3 with the 30-minute limit in `specs/001-sync-protocol/contracts/repo-checks.md` section 6.

### Scenario tests

- [x] T193 [US10] Write scenario tests SP-208, SP-209, SP-211, SP-213, SP-214, SP-221 (injected environment, determinism, crash coverage on a matrix filtered to the groups built so far, restore coverage, clock independence, and fault registration) in `packages/scenarios/test/us10-simulation.test.ts`.
- [ ] T194 [US10] Checkpoint for User Story 10: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js packages/scenarios/dist/test/us06-restored-server.test.js packages/scenarios/dist/test/us06-restored-server-b.test.js packages/scenarios/dist/test/us10-simulation.test.js`, `node packages/sim-kernel/dist/src/cli.js run --partial` and `node packages/sim-kernel/dist/src/cli.js matrix --groups S,B,D,P,C` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes. The full `npm run sim` and `npm run sim:matrix` runs are gated in the proof phase.

---

## Phase 10: User Story 11 - Ordinary recovery paths stay safe under independent review (Priority: P1)

**Goal**: Renaming offline, restoring a phone or writing during a long first sync all keep the person's work, and one faulty device cannot stop anyone else.

**Independent Test**: Run each schedule in the kernel and assert the stated final state and invariants. Depends on User Stories 1 to 6 and 10, and pulls forward the small parts of User Stories 7 to 9 that its scenarios need.

### Behaviour pulled forward from P2 stories

- [x] T195 [US11] Implement `DeviceStateView` over the store in `packages/server-core/src/device-state.ts`: cursor, lag counted in journal entries, queue, blocked, held and missing counts, last error, versions and last contact by the server's clock, using `data-model.md` `DeviceRecord.report` and `DeviceRecord.lastContactAt`, with the kit `runDeviceStateViewConformance` in `packages/server-core/src/testing/conformance/device-state-view.ts` and its run in `packages/server-core/test/device-state-view-conformance.test.ts` (FR-105).
- [x] T196 [US11] Implement state evaluation in `packages/device-core/src/status.ts`: report synced only when the queue is empty, no blocked, held or missing item exists, and the latest pull showed the cursor at the head in the current epoch using `data-model.md` `DeviceSyncState.lastPull`, with tests in `packages/device-core/test/status.test.ts` (FR-107, FR-119).
- [x] T197 [US11] Implement the capabilities response in `packages/server-core/src/capabilities.ts`: current and previous versions or that none exists, transfer chunk size and that the server is single-host, with tests in `packages/server-core/test/capabilities.test.ts` (FR-093, FR-094).
- [x] T198 [US11] Implement live updates: a hint for every committed entry whatever its origin in `packages/server-core/src/operation-pipeline.ts`, and in `packages/device-core/src/pull/hints.ts` a pull as soon as no other sequenced request is outstanding, with a timing test under the reference conditions in `packages/device-core/test/live-update-timing.test.ts` (FR-122).
- [x] T199 [US11] Complete checks in `packages/device-core/src/timers.ts`: a check starts within 5 minutes of active time, starts immediately on return to the app, sends each continuation as soon as the previous page is processed, and the timer stops counting during suspension, with tests in `packages/device-core/test/check-timing.test.ts` (FR-057, FR-123).

### Crash-safe local writes and group moves

- [x] T200 [US11] Implement the torn-write rule in `packages/device-core/src/pull/intents.ts`: a `started` write that finds content matching neither side leaves it at the path, stages it, queues a conflict copy and sets `data-model.md` `VaultIntent.awaitingCopy`, finishes only after that copy is acknowledged, during a reconcile offers the content instead, and has `awaitingCopy` intents removed when a cold-start ID is recorded, with tests in `packages/device-core/test/pull-torn-writes.test.ts` (FR-125).
- [x] T201 [US11] Implement held-content confirmation in `packages/server-core/src/held-confirmation.ts`: answer a `confirm-held` request only after Table R passes, pin each held hash under the FR-069 rules in one commit before answering, and answer `not-held` on `content-gone`, with tests in `packages/server-core/test/held-confirmation.test.ts` (FR-069, FR-138).
- [x] T202 [US11] Implement `user-choice` handling in `packages/device-core/src/user-choices.ts`: `keep` changes nothing, `remove-local-copy` first sends `confirm-held` in the current epoch, then commits a `remove-held` intent that checks `data-model.md` `HeldItem.contentHash`, a `not-held` answer or changed content keeps the file as a new local file, no answer removes nothing, an unfinished removal is never resumed after a restart, `download-again` is refused while `data-model.md` `MissingItem.holdId` names an unresolved hold, and no choice sends a delete or move, with tests in `packages/device-core/test/user-choices.test.ts` (FR-074, FR-119, FR-134, FR-138).
- [x] T203 [US11] Implement the single bulk action for held items through `HeldItemChoices` in `packages/device-core/src/cold-start/held-items.ts`, running only on the user's explicit choice and sending no delete, with a separate hash-checked intent per item, with tests in `packages/device-core/test/held-items-bulk.test.ts` (FR-118).

### Whole-vault restore and undo

- [x] T204 [US11] Implement whole-vault restore in `packages/server-core/src/vault-restore.ts`: one commit of the job and undo point before any file changes, one file per lane input with derived operation IDs, the restore rows of `specs/001-sync-protocol/contracts/machine-interface.md` section 4.7, including content no longer held and a `content-gone` commit, which keep the file and list it, with a deleted file staying deleted and getting no revision, and resume after a crash with the same results and list, using `data-model.md` `VaultRestoreJob.nextFile`, `VaultRestoreJob.listed` and `UndoPoint.restoreJobId`, with tests in `packages/server-core/test/vault-restore.test.ts` (FR-126, FR-127).
- [x] T205 [US11] Implement undo in `packages/server-core/src/vault-restore.ts`: the undo rows of `specs/001-sync-protocol/contracts/machine-interface.md` section 4.7, a conflict copy in the same commit as the replacing revision using the `undo-copy` operation ID, and refusal when `data-model.md` `UndoPoint.position` is no longer in the current history, with tests in `packages/server-core/test/vault-undo.test.ts` (FR-128).
- [x] T206 [US11] Implement undo point protection and deletion in `packages/server-core/src/vault-restore.ts`: no automatic expiry, protection survives quota and the floor, deletion releases protection with no journal entry, and deletion is refused while an unfinished job depends on it, with tests in `packages/server-core/test/undo-point.test.ts` (FR-129).
- [x] T207 [US11] Extend `packages/sim-kernel/src/crash-matrix.ts` with the torn-write run of pull crash point P2, whole-vault crash points V1 to V3, the crash before the undo point flushes, inside an undo's conflict-copy commit and at the finish commit, comparing every result with the same job run with no crash, with tests in `packages/sim-kernel/test/crash-matrix-restore.test.ts` (FR-110).
- [x] T208 [US11] Extend `packages/sim-kernel/src/workload.ts` with whole-vault restores, undos, undo point deletes, web and API changes, app suspension, paths outside the synced set, held-item and missing-item choices, and guard holds on disk-change batches, with tests in `packages/sim-kernel/test/workload-recovery.test.ts`.

### Scenario tests

- [x] T209 [US11] Write scenario tests SP-222, SP-223, SP-224, SP-225, SP-229, SP-241, SP-242, SP-263, SP-264, SP-271, SP-272, SP-273, SP-274, SP-282, SP-290 (queue bases, retries and entries the device already holds) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T210 [US11] Write scenario tests SP-243, SP-244, SP-245, SP-246, SP-247, SP-248, SP-261, SP-278, SP-283, SP-285, SP-295, SP-296 (path edges, opaque merges and blocked items) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [ ] T211 [US11] Write scenario tests SP-226, SP-228, SP-238, SP-239, SP-240, SP-257, SP-262, SP-279, SP-286, SP-291, SP-292, SP-293, SP-294, SP-312 (reconcile and manifest edge cases) in `packages/scenarios/test/us11-independent-review.test.ts`.
  Not complete: SP-257, SP-279 and SP-286 are listed above and have no scenario test yet.
- [x] T212 [US11] Write scenario tests SP-230, SP-231, SP-232, SP-233, SP-234, SP-235, SP-236, SP-237, SP-275, SP-276, SP-277, SP-304, SP-306, SP-307, SP-310 (identity, epoch and restore edge cases) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T213 [US11] Write scenario tests SP-249, SP-250, SP-251, SP-252, SP-253, SP-254, SP-255, SP-256, SP-258, SP-280 (device state, holds, compaction, restart gap and recycle-bin restore) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T214 [US11] Write scenario tests SP-227, SP-281, SP-284, SP-287, SP-288, SP-301, SP-302, SP-311, SP-315, SP-329, SP-338 (serialised writers and invariant false-alarm checks) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T215 [US11] Write scenario tests SP-305, SP-308, SP-309, SP-313, SP-331, SP-332, SP-340, SP-341 (crash-safe local writes and waiting group moves) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T216 [US11] Write scenario tests SP-259, SP-316 to SP-326, SP-333 to SP-337, SP-339, SP-342, SP-348 (whole-vault restore and undo) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T217 [US11] Write scenario tests SP-260, SP-297, SP-298, SP-299, SP-300, SP-314, SP-327, SP-328 (transfer authorisation, capabilities, live updates and active time) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T218 [US11] Write scenario tests SP-343, SP-352, SP-353 (echoes during a user save, hashing the staged bytes, and applying a delete entry) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [ ] T219 [US11] Write scenario tests SP-344, SP-345, SP-351 (adopting a volume, held disk changes and a failed startup step) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T220 [US11] Write scenario tests SP-346, SP-347 (bounded conflict-copy path search) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T221 [US11] Write scenario tests SP-349, SP-350 (held-item and missing-item choices) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T222 [US11] Write scenario tests SP-354, SP-361, SP-362, SP-363 (preserved disk content, the finding lifecycle and restored old copies) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T223 [US11] Write scenario tests SP-355, SP-356, SP-357 (held items after a rollback or retention, and confirmed removal) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T224 [US11] Write scenario tests SP-358, SP-359, SP-360 (echoes decided from current state and recording order) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T225 [US11] Write scenario tests SP-364, SP-365, SP-366 (the sequence limit, a crash inside confirm restore and durable volume adoption) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [x] T226 [US11] Write scenario tests SP-367, SP-372, SP-373, SP-374, SP-375, SP-377 to SP-386, SP-388 (temporary moves, user deletes during a move, deleting a queued create, and events and pull entries during a recording) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [ ] T227 [US11] Write scenario tests SP-368, SP-369, SP-370, SP-371, SP-376, SP-387 (plain-file release, missing files, held findings beside a missing file, and displaced bytes) in `packages/scenarios/test/us11-independent-review.test.ts`.
- [ ] T228 [US11] Checkpoint for User Story 11: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js packages/scenarios/dist/test/us06-restored-server.test.js packages/scenarios/dist/test/us06-restored-server-b.test.js packages/scenarios/dist/test/us10-simulation.test.js packages/scenarios/dist/test/us11-independent-review-a.test.js packages/scenarios/dist/test/us11-independent-review-b.test.js packages/scenarios/dist/test/us11-independent-review-c.test.js packages/scenarios/dist/test/us11-independent-review-d.test.js packages/scenarios/dist/test/us11-independent-review-e.test.js packages/scenarios/dist/test/us11-independent-review-f.test.js packages/scenarios/dist/test/us11-independent-review-g.test.js packages/scenarios/dist/test/us11-independent-review-h.test.js packages/scenarios/dist/test/us11-independent-review-p.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 11: User Story 7 - Upgrades never strand a device (Priority: P2)

**Goal**: A device on the previous protocol version and one on the current version keep syncing with each other, and a device too old to continue says so and loses nothing.

**Independent Test**: Run a device at the previous version alongside one at the current version against one server through a shared scenario, and compare the final states. Depends on User Stories 1 to 4 for the operations it replays.

### Implementation

- [x] T229 [US7] Implement version handling in `packages/server-core/src/versions.ts`: serve each request at the version it states through `VersionRegistry`, state that version in the response, and reject any other version naming the supported ones, with tests in `packages/server-core/test/versions.test.ts` (FR-086, FR-087, FR-088).
- [x] T230 [US7] Present journal entries for the requesting version through `presentEntry` in `packages/server-core/src/pull.ts`, with outcomes, ordering and acknowledgement identical across versions, with tests in `packages/server-core/test/pull-versions.test.ts` (FR-089).
- [x] T231 [US7] Return `not-representable` in `packages/server-core/src/operation-pipeline.ts` for an operation whose entry a supported version cannot represent, and keep `data-model.md` `OperationRecord.result` version-neutral so a retry after an upgrade returns the original outcome, with tests in `packages/server-core/test/operation-versions.test.ts` (FR-090, FR-091).
- [x] T232 [US7] Implement version selection in `packages/device-core/src/versions.ts`: read the server's capabilities and send at the highest version both sides support, with tests in `packages/device-core/test/versions.test.ts` (FR-088, FR-094).
- [x] T233 [US7] Implement the synthetic version 0 codec in `packages/sim-kernel/src/testing/version-zero.ts`, which no shipped package imports and which the scenario world and the `mixed-version` profile both register, per `specs/001-sync-protocol/contracts/wire-protocol.md` section 2.
- [x] T234 [US7] Add the `mixed-version` profile to `packages/sim-kernel/src/profiles.ts`, with one device at the synthetic previous version, and test it in `packages/sim-kernel/test/profile-mixed-version.test.ts`.

### Scenario tests

- [x] T235 [US7] Write scenario tests SP-173 to SP-176, SP-181 to SP-183 (version negotiation, the encryption-envelope field and capabilities) in `packages/scenarios/test/us07-versions.test.ts`.
- [x] T236 [US7] Write scenario tests SP-177 to SP-180 (a mixed-version pair converging) in `packages/scenarios/test/us07-versions.test.ts`.
- [ ] T237 [US7] Checkpoint for User Story 7: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js packages/scenarios/dist/test/us06-restored-server.test.js packages/scenarios/dist/test/us06-restored-server-b.test.js packages/scenarios/dist/test/us07-versions.test.js packages/scenarios/dist/test/us10-simulation.test.js packages/scenarios/dist/test/us11-independent-review-a.test.js packages/scenarios/dist/test/us11-independent-review-b.test.js packages/scenarios/dist/test/us11-independent-review-c.test.js packages/scenarios/dist/test/us11-independent-review-d.test.js packages/scenarios/dist/test/us11-independent-review-e.test.js packages/scenarios/dist/test/us11-independent-review-f.test.js packages/scenarios/dist/test/us11-independent-review-g.test.js packages/scenarios/dist/test/us11-independent-review-h.test.js packages/scenarios/dist/test/us11-independent-review-p.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 12: User Story 8 - Large files and flaky networks just work (Priority: P2)

**Goal**: An upload continues where it stopped, and missing a "something changed" signal never leaves a device out of date for long.

**Independent Test**: Interrupt uploads and downloads at every chunk, drop every hint, and check that content arrives intact and all devices converge. Depends on User Stories 1 and 2 for the basic transfer path and on the check timing from User Story 11.

### Implementation

- [x] T238 [US8] Complete upload sessions in `packages/server-core/src/transfer.ts`: a session belongs to one vault, device, content hash and epoch through `data-model.md` `UploadSession.vaultId`, `UploadSession.deviceId`, `UploadSession.contentHash` and `UploadSession.epoch`, stays valid at least 7 days after `data-model.md` `UploadSession.lastActivityAt`, follows section 5.7, and skips an upload only for content held by the same vault, with tests in `packages/server-core/test/transfer-sessions.test.ts` (FR-098, FR-099, FR-100).
- [x] T239 [US8] Extend `packages/device-core/src/push/upload.ts`: ask which chunks the server holds and send only the rest, resend a refused chunk, and start a new session after expiry with the edit still queued, with tests in `packages/device-core/test/push-upload-resume.test.ts` (FR-096, FR-097, FR-099).
- [x] T240 [US8] Implement resumable downloads in `packages/device-core/src/pull/download.ts`: continue from the offset already held and verify the assembled content before any vault write, with tests in `packages/device-core/test/pull-download-resume.test.ts` (FR-053, FR-101).

### Scenario tests

- [x] T241 [US8] Write scenario tests SP-184 to SP-192 (resumable, verified and vault-scoped transfers) in `packages/scenarios/test/us08-transfer-and-hints.test.ts`.
- [x] T242 [US8] Write scenario tests SP-193 to SP-197 (lost, duplicated and reordered hints) in `packages/scenarios/test/us08-transfer-and-hints.test.ts`.
- [ ] T243 [US8] Checkpoint for User Story 8: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js packages/scenarios/dist/test/us06-restored-server.test.js packages/scenarios/dist/test/us06-restored-server-b.test.js packages/scenarios/dist/test/us07-versions.test.js packages/scenarios/dist/test/us08-transfer-and-hints.test.js packages/scenarios/dist/test/us10-simulation.test.js packages/scenarios/dist/test/us11-independent-review-a.test.js packages/scenarios/dist/test/us11-independent-review-b.test.js packages/scenarios/dist/test/us11-independent-review-c.test.js packages/scenarios/dist/test/us11-independent-review-d.test.js packages/scenarios/dist/test/us11-independent-review-e.test.js packages/scenarios/dist/test/us11-independent-review-f.test.js packages/scenarios/dist/test/us11-independent-review-g.test.js packages/scenarios/dist/test/us11-independent-review-h.test.js packages/scenarios/dist/test/us11-independent-review-p.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 13: User Story 9 - The owner can see which devices are behind (Priority: P2)

**Goal**: The owner sees which device is out of date, how far behind it is and what went wrong, and a device says "synced" only when that is true.

**Independent Test**: Script device reports and clock advances, then read the server's per-device state. Depends on the device state view and status evaluation pulled forward into User Story 11.

### Implementation

- [x] T244 [US9] Implement the `behind` and `beyond retention` flags in `packages/server-core/src/device-state.ts`, evaluated from the `timer` input by the server's clock using `data-model.md` `DeviceRecord.flags`, `DeviceRecord.cursorAdvancedAt` and `DeviceRecord.lastAckAt`, clearing when the condition ends, with tests in `packages/server-core/test/device-flags.test.ts` (FR-008, FR-106).
- [x] T245 [US9] Complete `packages/device-core/src/status.ts`: report syncing, offline with the queue length, and error with a message code saying what to do, with tests in `packages/device-core/test/status-reporting.test.ts` (FR-104, FR-107).

### Scenario tests

- [x] T246 [US9] Write scenario tests SP-198 to SP-207 (device reports, flags and accurate device state) in `packages/scenarios/test/us09-device-reporting.test.ts`.
- [ ] T247 [US9] Checkpoint for User Story 9: `npm run build`, `npm run lint`, `npm run test:unit` and `node --enable-source-maps --test packages/scenarios/dist/test/us01-push-and-ack.test.js packages/scenarios/dist/test/us02-pull.test.js packages/scenarios/dist/test/us03-concurrent-changes.test.js packages/scenarios/dist/test/us04-moves.test.js packages/scenarios/dist/test/us05-recovered-devices.test.js packages/scenarios/dist/test/us06-restored-server.test.js packages/scenarios/dist/test/us06-restored-server-b.test.js packages/scenarios/dist/test/us07-versions.test.js packages/scenarios/dist/test/us08-transfer-and-hints.test.js packages/scenarios/dist/test/us09-device-reporting.test.js packages/scenarios/dist/test/us10-simulation.test.js packages/scenarios/dist/test/us11-independent-review-a.test.js packages/scenarios/dist/test/us11-independent-review-b.test.js packages/scenarios/dist/test/us11-independent-review-c.test.js packages/scenarios/dist/test/us11-independent-review-d.test.js packages/scenarios/dist/test/us11-independent-review-e.test.js packages/scenarios/dist/test/us11-independent-review-f.test.js packages/scenarios/dist/test/us11-independent-review-g.test.js packages/scenarios/dist/test/us11-independent-review-h.test.js packages/scenarios/dist/test/us11-independent-review-p.test.js` must all exit 0, as validation 3 of `specs/001-sync-protocol/quickstart.md` describes.

---

## Phase 14: Proof and CI Completion

**Purpose**: Prove the whole protocol: planted faults, the 1,000-seed run, the crash matrix, golden digests, measured CI time and the finished CI workflow (plan build order, step 8).

### Planted faults

- [x] T248 Implement the planted-fault framework in `packages/sim-kernel/src/planted/registry.ts`: wrappers at the machine and double boundary only, each with a scripted schedule and a declared invariant, and no hook in any production package, with tests in `packages/sim-kernel/test/planted-registry.test.ts`.
- [x] T249 [P] Implement planted faults `skip-journal-entry` and `ignore-history-check` (INV-1) and `ack-before-flush` and `seen-not-durable` (INV-2) in `packages/sim-kernel/src/planted/convergence-faults.ts`.
- [x] T250 [P] Implement planted faults `missing-becomes-delete` (INV-3), `accept-invalid-merge` (INV-4), `ignore-operation-record` (INV-5) and `reuse-sequence` (INV-6) in `packages/sim-kernel/src/planted/journal-faults.ts`.
- [x] T251 [P] Implement planted faults `clear-on-timeout` and `lose-latest-on-recovery` (INV-7), `record-rejected-nonce` (INV-8) and `order-by-device-time` (INV-9) in `packages/sim-kernel/src/planted/device-faults.ts`.
- [x] T252 [P] Implement planted faults `discard-device-version` (INV-10), `base-from-move-result` and `stale-base-revive` (INV-11) and `unserialised-owner-action` (INV-12, also reporting INV-3) in `packages/sim-kernel/src/planted/decision-faults.ts`.
- [ ] T253 Implement the `sim planted` command in `packages/sim-kernel/src/cli.ts` and its proof in `packages/sim-kernel/src/planted/prove.ts`: each fault reports only its declared invariants and the seed, replays to the same invariant and step, passes without the fault, and is found by the random workload within the first 200 seeds of its profile, with kernel tests for `seen-not-durable` and `ignore-history-check` in `packages/sim-kernel/test/planted-proof.test.ts` (FR-111, FR-112).
- [ ] T254 Write scenario tests SP-210, SP-212, SP-215 to SP-220 (failing-seed replay, the report-backed run and seed budget, and planted faults for INV-1 to INV-5) in `packages/scenarios/test/us10-simulation.test.ts`.
- [x] T255 Write scenario tests SP-265 to SP-270, SP-289, SP-303, SP-330 (planted faults for INV-6 to INV-12) in `packages/scenarios/test/us11-independent-review.test.ts`.

### Large-vault scenarios

- [ ] T262 Write scenario tests SP-059 (a first sync of 200,000 files) in `packages/scenarios/test/us02-pull.test.ts` and SP-149 (a manifest of 8,312 files read across an interruption) in `packages/scenarios/test/us05-recovered-devices.test.ts`, once the kernel can build and settle vaults of that size, deferred from T164 and T163 by the owner on 2026-11-21 (FR-055, FR-075).

### Full runs

- [ ] T256 Run `npm run sim` for all 1,000 seeds until it reports 0 violations of INV-1 to INV-12 and the coverage floor is met, adding each failure found to `packages/sim-kernel/regressions/seeds.json` and `packages/sim-kernel/regressions/schedules/` in the same change as its fix (FR-111, FR-112, FR-113).
- [x] T257 Run `npm run sim:matrix` until every one of the 34 catalogue IDs in `packages/sim-kernel/src/crash-points.ts` is reached and each edit yields exactly one revision, with no edit lost or duplicated, including the second crash during recovery (FR-110).
- [ ] T258 Record trace digests for 20 seeds in `packages/sim-kernel/golden/trace-digests.json` using a new `sim golden --write` command in `packages/sim-kernel/src/cli.ts`, and confirm `sim golden --check` passes on Node 24.19.0, 24.22.3 and 26.13.1 (rule K10).

### CI completion

- [ ] T259 Measure the real `sim run`, `sim matrix` and `sim planted` times on 4 workers from `sim-report.json`, compare them with the estimates in `specs/001-sync-protocol/contracts/simulation-kernel.md` section 10, and record the results in `docs/ORCHESTRATION-LOG.md`. If a job would pass its 30-minute limit, make runs cheaper and leave the seed budget unchanged.
- [ ] T260 Complete `.github/workflows/ci.yml` by adding the `planted` and `golden` jobs, adding `repo-checks trace` to the `scenario` job, and replacing `sim run --partial` and the filtered `sim matrix` in the `simulation` job with the full commands, all from `specs/001-sync-protocol/contracts/repo-checks.md` section 6, including the `sim-report.json` artifact passed from `simulation` to `scenario` and the upload of `sim-failures/` on failure.
- [ ] T261 Final checkpoint: `npm ci`, then `npm run check`, must exit 0. `npm run test:scenarios` must print `trace: 388 in spec, 388 declared, 388 passed`, `npm run sim:planted` must print `planted: 16 of 16 detected, 12 of 12 invariants covered`, `node packages/sim-kernel/dist/src/cli.js run --seeds 10` must exit non-zero, and every validation and success criterion in `specs/001-sync-protocol/quickstart.md` must be confirmed.

---

## Dependencies & Execution Order

### Phase Dependencies

Phases run in numerical order. The order follows the plan's build order and puts every P1 story before the P2 stories.

| Phase          | Depends on           | Reason                                                                                                                                     |
| -------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Setup        | Nothing              | The checks exist before the code they guard                                                                                                |
| 2 Foundational | Phase 1              | Blocks every story                                                                                                                         |
| 3 US1          | Phase 2              | Builds the write path, the decision tables E, C, V, B and D, and the pull path, because every scenario run ends with all devices converged |
| 4 US2          | Phase 3              | Adds retention timer work and the pull scenarios on the pull path from Phase 3                                                             |
| 5 US3          | Phases 3 and 4       | Conflicts need both pushes and pulls                                                                                                       |
| 6 US4          | Phases 3 to 5        | Moves race edits and deletes                                                                                                               |
| 7 US5          | Phases 3 to 6        | A reconcile reuses pull, offers and every outcome                                                                                          |
| 8 US6          | Phase 7              | Recovery from a restored server runs through the reconcile                                                                                 |
| 9 US10         | Phases 3 to 8        | The kernel's workload exercises the behaviour built so far                                                                                 |
| 10 US11        | Phases 3 to 9        | Its schedules combine earlier behaviour                                                                                                    |
| 11 US7         | Phases 3 to 6 and 10 | Replays the earlier operations at two versions                                                                                             |
| 12 US8         | Phases 3, 4 and 10   | Extends the basic transfer path and the check timing                                                                                       |
| 13 US9         | Phase 10             | Extends the device state view and status evaluation                                                                                        |
| 14 Proof       | All earlier phases   | The coverage floor and planted faults need the whole protocol                                                                              |

### User Story Dependencies

These stories are **not independent**. Each one builds on code from those before it, and the Independent Test of a story assumes its dependencies are complete. The real cross-story dependencies are:

- **Pull is built inside US1.** Every scenario run ends only when all devices have converged, so T097 to T108 build the pull path in Phase 3, before the US1 scenarios run.
- **Scenarios deferred to US3.** SP-048 to SP-051 belong to the US2 test file but leave an edit that needs `stale` or `revived` handling (SP-049's reverted edit is recorded and comes back stale), so T137 adds them in Phase 5.
- **Scenarios deferred to US5.** SP-006, SP-007, SP-057 and SP-059 belong to the US1 and US2 test files but need a complete cold-start reconcile, so T164 adds them in Phase 7.
- **Large-vault scenarios deferred to the proof phase.** SP-059 (200,000 files) and SP-149 (8,312 files) need vaults the kernel cannot yet build and settle at a usable cost, because its cost per step grows with the vault. The owner deferred them on 2026-11-21, so T262 adds them in Phase 14.
- **Scenario deferred to US10.** SP-002 belongs to the US1 test file but needs the `flush-delay` fault, so T183 adds it in Phase 9. Until then FR-039 has no scenario coverage.
- **Behaviour pulled forward into US11.** US11 is P1, but some of its scenarios need behaviour that its natural owners, the P2 stories, would otherwise build later. T195 to T199 build that behaviour in Phase 10: the device state view (FR-105), status evaluation (FR-107), the capabilities response (FR-093, FR-094), live updates (FR-122) and check timing (FR-123). US7, US8 and US9 extend this work and test it through their own scenarios.
- **Planted faults moved to the proof phase.** Scenarios SP-210, SP-212, SP-215 to SP-220, SP-265 to SP-270, SP-289, SP-303 and SP-330 are in the US10 and US11 test files, but they need planted faults or the full-run report, so T254 and T255 add them in Phase 14.
- **Transfer and hints start early.** US1 needs uploads (T090, T096), downloads and hints (T098, T099, T107), because no edit can reach the server or another device without them. US8 adds resume, session rules and hint robustness.
- **CI grows with the code.** The `scenario` job joins in T115, right after the US1 checkpoint, and the `simulation` job joins in T192, once the kernel can run seeds. T260 finishes the workflow. A feature branch merges into `main` only after every job passes.

### Within Each Story

- A story's code and its scenario tests land together. A scenario task follows the implementation tasks it exercises, and every scenario must pass before the phase checkpoint.
- Unit tests named in an implementation task are written with that task, and fail before the code exists.
- Decision tables come before the pipeline that calls them, and server behaviour before the device behaviour that reacts to it.

### Parallel Opportunities

Tasks marked [P] in the same run below touch different files and depend only on completed work.

| Phase | Tasks that can run together                                                                      |
| ----- | ------------------------------------------------------------------------------------------------ |
| 1     | T003 to T006; T010 to T017                                                                       |
| 2     | T021 to T024; T026 to T027; T030 to T033; T035 to T037; T040 to T048; T052 to T063; T067 to T069 |
| 3     | T074 to T082                                                                                     |
| 5     | T121 to T122                                                                                     |
| 9     | T179 to T183                                                                                     |
| 14    | T249 to T252                                                                                     |

## Parallel Example: User Story 1

```bash
# After Phase 2, launch the journal helpers and decision tables together:
Task: "T074: Implement sequence assignment in packages/server-core/src/journal/sequence.ts"
Task: "T075: Implement the history-check chain and entryDigest in packages/server-core/src/journal/chai"
Task: "T076: Implement authenticated epochs, lineages and positions and the position records in package"
Task: "T077: Implement revision building in packages/server-core/src/journal/revisions.ts"
Task: "T078: Implement Table E as decideEdit in packages/server-core/src/decide/edit.ts, with a first-m"
Task: "T079: Implement Table C as decideCreate in packages/server-core/src/decide/create.ts, with a fir"
Task: "T080: Implement Table V as decideMove in packages/server-core/src/decide/move.ts, including row "
Task: "T081: Implement Table B as decideFolderMove in packages/server-core/src/decide/folder-move.ts, w"
Task: "T082: Implement Table D as decideDelete in packages/server-core/src/decide/delete.ts, with a fir"
```

## Parallel Example: Doubles and Conformance Kits

```bash
# After the conformance harness exists:
Task: "T040: Implement ScriptedPathPolicy in packages/protocol/src/testing/scripted-path-policy.ts"
Task: "T041: Implement RevisionSuffixCopyPath with the 16-attempt directory rule and a scripted all-occ"
Task: "T042: Implement ScriptedMergePolicy in packages/protocol/src/testing/scripted-merge-policy.ts"
Task: "T043: Implement plain TypeScript SHA-256 and HMAC-SHA-256 in packages/protocol/src/sha256.ts"
Task: "T044: Implement RecordingHeldItemChoices in packages/device-core/src/testing/recording-held-item"
Task: "T045: Implement InMemoryDeviceStore in packages/device-core/src/testing/in-memory-device-store.t"
Task: "T046: Implement LocalVaultDouble in packages/device-core/src/testing/local-vault-double.ts"
Task: "T048: Implement ScriptedDeviceCapabilities (also serving as DeviceCapabilitiesSource) in package"
```

---

## Implementation Strategy

### MVP First

1. Complete Phases 1 and 2.
2. Complete Phase 3 (US1), the first demonstrable increment: one device pushes edits exactly once through any crash.
3. **Stop and validate** at the checkpoint T114.

US1 alone is not releasable. Nothing in this feature is complete until the Phase 14 proof passes, because the feature exists to prove the protocol safe.

### Incremental Delivery

Deliver the P1 stories in the order US1, US2, US3, US4, US5, US6, US10, US11, then the P2 stories US7, US8, US9, then the proof. Stop at each checkpoint and do not start the next phase until its commands pass.

### Parallel Team Strategy

Work can be shared within a phase only across the [P] runs listed above. Tasks that touch a shared file, such as `packages/server-core/src/operation-pipeline.ts`, `packages/device-core/src/pull/apply-entry.ts` or one scenario test file, run in the listed order.

---

## Coverage Tables

### Requirements to tasks

| Requirement | Tasks                                                |
| ----------- | ---------------------------------------------------- |
| FR-001      | T077, T079                                           |
| FR-002      | T080                                                 |
| FR-003      | T077                                                 |
| FR-004      | T077                                                 |
| FR-005      | T022, T077                                           |
| FR-006      | T077, T139                                           |
| FR-007      | T074                                                 |
| FR-008      | T057, T058, T181, T244                               |
| FR-009      | T097                                                 |
| FR-010      | T075, T076, T168                                     |
| FR-011      | T126                                                 |
| FR-012      | T050, T116                                           |
| FR-013      | T025, T085, T100                                     |
| FR-014      | T093, T095                                           |
| FR-015      | T028, T083, T085                                     |
| FR-016      | T028, T095, T160                                     |
| FR-017      | T026, T085                                           |
| FR-018      | T025                                                 |
| FR-019      | T022, T091                                           |
| FR-020      | T091                                                 |
| FR-021      | T086                                                 |
| FR-022      | T049, T086                                           |
| FR-023      | T086                                                 |
| FR-024      | T086                                                 |
| FR-025      | T086, T096                                           |
| FR-026      | T092                                                 |
| FR-027      | T049, T086, T088, T089, T116                         |
| FR-028      | T078                                                 |
| FR-029      | T121, T123, T132                                     |
| FR-030      | T122, T124, T132                                     |
| FR-031      | T079                                                 |
| FR-032      | T080, T139, T142                                     |
| FR-033      | T081, T140, T141, T144, T145                         |
| FR-034      | T082, T125, T139                                     |
| FR-035      | T131                                                 |
| FR-036      | T125, T133                                           |
| FR-037      | T126, T133                                           |
| FR-038      | T127, T128                                           |
| FR-039      | T049, T086                                           |
| FR-040      | T094                                                 |
| FR-041      | T094, T132, T142                                     |
| FR-042      | T094                                                 |
| FR-043      | T093, T108                                           |
| FR-044      | T094, T141                                           |
| FR-045      | T091, T141                                           |
| FR-046      | T091                                                 |
| FR-047      | T026, T097                                           |
| FR-048      | T100                                                 |
| FR-049      | T100, T102, T103, T104                               |
| FR-050      | T101, T102, T103, T143                               |
| FR-051      | T098, T104                                           |
| FR-052      | T101, T102, T103                                     |
| FR-053      | T103, T240                                           |
| FR-054      | T097, T105, T144, T145                               |
| FR-055      | T097                                                 |
| FR-056      | T083, T160                                           |
| FR-057      | T106, T199                                           |
| FR-058      | T093                                                 |
| FR-059      | T083                                                 |
| FR-060      | T083, T151, T160                                     |
| FR-061      | T083                                                 |
| FR-062      | T151                                                 |
| FR-063      | T155                                                 |
| FR-064      | T034, T151                                           |
| FR-065      | T155, T160                                           |
| FR-066      | T156, T157                                           |
| FR-067      | T083, T153                                           |
| FR-068      | T155, T157                                           |
| FR-069      | T150, T153, T201                                     |
| FR-070      | T156                                                 |
| FR-071      | T157                                                 |
| FR-072      | T159                                                 |
| FR-073      | T153, T157                                           |
| FR-074      | T158, T202                                           |
| FR-075      | T026, T152, T159                                     |
| FR-076      | T083, T168                                           |
| FR-077      | T166, T169, T171                                     |
| FR-078      | T126, T166                                           |
| FR-079      | T083, T168                                           |
| FR-080      | T167, T168                                           |
| FR-081      | T169                                                 |
| FR-082      | T166                                                 |
| FR-083      | T083, T169, T170, T171                               |
| FR-084      | T172                                                 |
| FR-085      | T157, T173                                           |
| FR-086      | T026, T031, T085, T229                               |
| FR-087      | T031, T229                                           |
| FR-088      | T229, T232                                           |
| FR-089      | T230                                                 |
| FR-090      | T231                                                 |
| FR-091      | T231                                                 |
| FR-092      | T025, T083                                           |
| FR-093      | T197                                                 |
| FR-094      | T027, T197, T232                                     |
| FR-095      | T027, T090, T154                                     |
| FR-096      | T239                                                 |
| FR-097      | T090, T096, T239                                     |
| FR-098      | T238                                                 |
| FR-099      | T238, T239                                           |
| FR-100      | T238                                                 |
| FR-101      | T098, T240                                           |
| FR-102      | T027, T099                                           |
| FR-103      | T107                                                 |
| FR-104      | T025, T085, T093, T245                               |
| FR-105      | T195                                                 |
| FR-106      | T244                                                 |
| FR-107      | T196, T245                                           |
| FR-108      | T034, T038                                           |
| FR-109      | T062, T065, T070                                     |
| FR-110      | T179, T180, T181, T182, T183, T188, T189, T207, T257 |
| FR-111      | T070, T186, T253, T256                               |
| FR-112      | T186, T190, T253, T256                               |
| FR-113      | T006, T191, T256                                     |
| FR-114      | T178                                                 |
| FR-115      | T074, T089                                           |
| FR-116      | T166, T169                                           |
| FR-117      | T151                                                 |
| FR-118      | T203                                                 |
| FR-119      | T091, T132, T133, T196, T202                         |
| FR-120      | T083, T151, T159                                     |
| FR-121      | T152, T159                                           |
| FR-122      | T198                                                 |
| FR-123      | T199                                                 |
| FR-124      | T057, T087, T109                                     |
| FR-125      | T200                                                 |
| FR-126      | T204                                                 |
| FR-127      | T204                                                 |
| FR-128      | T205                                                 |
| FR-129      | T206                                                 |
| FR-130      | T046, T091, T144                                     |
| FR-131      | T167, T171                                           |
| FR-132      | T054, T127, T128, T130                               |
| FR-133      | T041, T124, T127                                     |
| FR-134      | T202                                                 |
| FR-135      | T083, T089                                           |
| FR-136      | T047, T091, T096, T102, T103                         |
| FR-137      | T088, T127, T130                                     |
| FR-138      | T157, T201, T202                                     |
| FR-139      | T129, T130                                           |
| FR-140      | T129                                                 |
| FR-141      | T088                                                 |
| FR-142      | T088                                                 |
| FR-143      | T091, T092, T094, T132                               |
| FR-144      | T091, T101, T145                                     |

### Scenarios to tasks

| Scenarios                                                                                                              | Count   | Task | Test file                                        |
| ---------------------------------------------------------------------------------------------------------------------- | ------- | ---- | ------------------------------------------------ |
| SP-001, SP-003 to SP-005, SP-008, SP-009                                                                               | 6       | T110 | `us01-push-and-ack.test.ts`                      |
| SP-010 to SP-024                                                                                                       | 15      | T111 | `us01-push-and-ack.test.ts`                      |
| SP-025 to SP-033                                                                                                       | 9       | T112 | `us01-push-and-ack.test.ts`                      |
| SP-034 to SP-040                                                                                                       | 7       | T113 | `us01-push-and-ack.test.ts`                      |
| SP-041 to SP-046                                                                                                       | 6       | T117 | `us02-pull.test.ts`                              |
| SP-047, SP-052, SP-053                                                                                                 | 3       | T118 | `us02-pull.test.ts`                              |
| SP-054, SP-055, SP-056, SP-058, SP-060                                                                                 | 5       | T119 | `us02-pull.test.ts`                              |
| SP-061 to SP-074                                                                                                       | 14      | T134 | `us03-concurrent-changes.test.ts`                |
| SP-075 to SP-087                                                                                                       | 13      | T135 | `us03-concurrent-changes.test.ts`                |
| SP-088 to SP-091                                                                                                       | 4       | T136 | `us03-concurrent-changes.test.ts`                |
| SP-048 to SP-051                                                                                                       | 4       | T137 | `us02-pull.test.ts`                              |
| SP-092 to SP-101                                                                                                       | 10      | T146 | `us04-moves.test.ts`                             |
| SP-102 to SP-112                                                                                                       | 11      | T147 | `us04-moves.test.ts`                             |
| SP-113 to SP-115                                                                                                       | 3       | T148 | `us04-moves.test.ts`                             |
| SP-116 to SP-125                                                                                                       | 10      | T161 | `us05-recovered-devices.test.ts`                 |
| SP-126 to SP-136                                                                                                       | 11      | T162 | `us05-recovered-devices.test.ts`                 |
| SP-137 to SP-148, SP-150, SP-151                                                                                       | 14      | T163 | `us05-recovered-devices.test.ts`                 |
| SP-006, SP-007, SP-057                                                                                                 | 3       | T164 | `us01-push-and-ack.test.ts`, `us02-pull.test.ts` |
| SP-002                                                                                                                 | 1       | T183 | `us01-push-and-ack.test.ts`                      |
| SP-152 to SP-159                                                                                                       | 8       | T174 | `us06-restored-server.test.ts`                   |
| SP-160 to SP-166                                                                                                       | 7       | T175 | `us06-restored-server.test.ts`                   |
| SP-167 to SP-172                                                                                                       | 6       | T176 | `us06-restored-server.test.ts`                   |
| SP-208, SP-209, SP-211, SP-213, SP-214, SP-221                                                                         | 6       | T193 | `us10-simulation.test.ts`                        |
| SP-222, SP-223, SP-224, SP-225, SP-229, SP-241, SP-242, SP-263, SP-264, SP-271, SP-272, SP-273, SP-274, SP-282, SP-290 | 15      | T209 | `us11-independent-review.test.ts`                |
| SP-243, SP-244, SP-245, SP-246, SP-247, SP-248, SP-261, SP-278, SP-283, SP-285, SP-295, SP-296                         | 12      | T210 | `us11-independent-review.test.ts`                |
| SP-226, SP-228, SP-238, SP-239, SP-240, SP-257, SP-262, SP-279, SP-286, SP-291, SP-292, SP-293, SP-294, SP-312         | 14      | T211 | `us11-independent-review.test.ts`                |
| SP-230, SP-231, SP-232, SP-233, SP-234, SP-235, SP-236, SP-237, SP-275, SP-276, SP-277, SP-304, SP-306, SP-307, SP-310 | 15      | T212 | `us11-independent-review.test.ts`                |
| SP-249, SP-250, SP-251, SP-252, SP-253, SP-254, SP-255, SP-256, SP-258, SP-280                                         | 10      | T213 | `us11-independent-review.test.ts`                |
| SP-227, SP-281, SP-284, SP-287, SP-288, SP-301, SP-302, SP-311, SP-315, SP-329, SP-338                                 | 11      | T214 | `us11-independent-review.test.ts`                |
| SP-305, SP-308, SP-309, SP-313, SP-331, SP-332, SP-340, SP-341                                                         | 8       | T215 | `us11-independent-review.test.ts`                |
| SP-259, SP-316 to SP-326, SP-333 to SP-337, SP-339, SP-342, SP-348                                                     | 20      | T216 | `us11-independent-review.test.ts`                |
| SP-260, SP-297, SP-298, SP-299, SP-300, SP-314, SP-327, SP-328                                                         | 8       | T217 | `us11-independent-review.test.ts`                |
| SP-343, SP-352, SP-353                                                                                                 | 3       | T218 | `us11-independent-review.test.ts`                |
| SP-344, SP-345, SP-351                                                                                                 | 3       | T219 | `us11-independent-review.test.ts`                |
| SP-346, SP-347                                                                                                         | 2       | T220 | `us11-independent-review.test.ts`                |
| SP-349, SP-350                                                                                                         | 2       | T221 | `us11-independent-review.test.ts`                |
| SP-354, SP-361, SP-362, SP-363                                                                                         | 4       | T222 | `us11-independent-review.test.ts`                |
| SP-355, SP-356, SP-357                                                                                                 | 3       | T223 | `us11-independent-review.test.ts`                |
| SP-358, SP-359, SP-360                                                                                                 | 3       | T224 | `us11-independent-review.test.ts`                |
| SP-364, SP-365, SP-366                                                                                                 | 3       | T225 | `us11-independent-review.test.ts`                |
| SP-367, SP-372, SP-373, SP-374, SP-375, SP-377 to SP-386, SP-388                                                       | 16      | T226 | `us11-independent-review.test.ts`                |
| SP-368, SP-369, SP-370, SP-371, SP-376, SP-387                                                                         | 6       | T227 | `us11-independent-review.test.ts`                |
| SP-173 to SP-176, SP-181 to SP-183                                                                                     | 7       | T235 | `us07-versions.test.ts`                          |
| SP-177 to SP-180                                                                                                       | 4       | T236 | `us07-versions.test.ts`                          |
| SP-184 to SP-192                                                                                                       | 9       | T241 | `us08-transfer-and-hints.test.ts`                |
| SP-193 to SP-197                                                                                                       | 5       | T242 | `us08-transfer-and-hints.test.ts`                |
| SP-198 to SP-207                                                                                                       | 10      | T246 | `us09-device-reporting.test.ts`                  |
| SP-210, SP-212, SP-215 to SP-220                                                                                       | 8       | T254 | `us10-simulation.test.ts`                        |
| SP-265 to SP-270, SP-289, SP-303, SP-330                                                                               | 9       | T255 | `us11-independent-review.test.ts`                |
| SP-059, SP-149                                                                                                         | 2       | T262 | `us02-pull.test.ts`, `us05-recovered-devices.test.ts`|
| **Total**                                                                                                              | **388** |      |                                                  |

### Invariants to tasks

| Invariant | Tasks that implement, plant or prove it |
| --------- | --------------------------------------- |
| INV-1     | T067, T249, T254, T256                  |
| INV-2     | T067, T249, T254, T256                  |
| INV-3     | T068, T250, T252, T254, T256            |
| INV-4     | T068, T250, T254, T256                  |
| INV-5     | T068, T250, T254, T256                  |
| INV-6     | T068, T250, T255, T256                  |
| INV-7     | T069, T251, T255, T256                  |
| INV-8     | T049, T068, T085, T251, T255, T256      |
| INV-9     | T069, T070, T186, T251, T255, T256      |
| INV-10    | T067, T252, T255, T256                  |
| INV-11    | T069, T252, T255, T256                  |
| INV-12    | T069, T252, T255, T256                  |

### Planted faults to tasks

Every fault also runs under `T253` (proof framework) and is exercised by the scenario tasks T254 and T255.

| Planted fault               | Invariant | Task |
| --------------------------- | --------- | ---- |
| `skip-journal-entry`        | INV-1     | T249 |
| `ignore-history-check`      | INV-1     | T249 |
| `ack-before-flush`          | INV-2     | T249 |
| `seen-not-durable`          | INV-2     | T249 |
| `missing-becomes-delete`    | INV-3     | T250 |
| `accept-invalid-merge`      | INV-4     | T250 |
| `ignore-operation-record`   | INV-5     | T250 |
| `reuse-sequence`            | INV-6     | T250 |
| `clear-on-timeout`          | INV-7     | T251 |
| `lose-latest-on-recovery`   | INV-7     | T251 |
| `record-rejected-nonce`     | INV-8     | T251 |
| `order-by-device-time`      | INV-9     | T251 |
| `discard-device-version`    | INV-10    | T252 |
| `base-from-move-result`     | INV-11    | T252 |
| `stale-base-revive`         | INV-11    | T252 |
| `unserialised-owner-action` | INV-12    | T252 |

### Fault types to tasks

| Fault type              | Task |
| ----------------------- | ---- |
| `message-loss`          | T179 |
| `message-duplicate`     | T179 |
| `message-reorder`       | T179 |
| `message-delay`         | T179 |
| `partition`             | T179 |
| `server-crash`          | T180 |
| `device-crash`          | T180 |
| `clock-skew`            | T181 |
| `restore-older-journal` | T182 |
| `rebuild-journal`       | T182 |
| `device-state-loss`     | T183 |
| `device-clone`          | T183 |
| `flush-delay`           | T183 |
| `secret-loss`           | T182 |
| `live-connection-down`  | T183 |
| `restart-gap-collide`   | T182 |

### Crash point groups to tasks

| Group  | Boundaries                                            | Tasks            |
| ------ | ----------------------------------------------------- | ---------------- |
| S1-S11 | Server write path, acceptance, lineage, owner actions | T063, T188, T257 |
| B1-B4  | Startup steps                                         | T063, T188, T257 |
| D1-D6  | Device queue                                          | T063, T189, T257 |
| P1-P4  | Pull and local apply                                  | T063, T189, T257 |
| C1-C6  | Cold-start reconcile                                  | T063, T189, T257 |
| V1-V3  | Whole-vault restore and undo                          | T063, T207, T257 |

### Decision tables to tasks

| Table | Subject                  | Tasks            |
| ----- | ------------------------ | ---------------- |
| E     | Edit                     | T078, T187       |
| M     | Merge                    | T121, T187       |
| C     | Create                   | T079, T187       |
| V     | Move                     | T080, T187       |
| B     | Folder move              | T081, T187       |
| D     | Delete                   | T082, T187       |
| K     | Reconcile offer          | T150, T187       |
| O     | Operation outcomes       | T028, T094, T187 |
| R     | Request-level rejections | T028, T083, T187 |

### Table H interfaces to tasks

| Interface                  | Interface defined | Double         | Conformance kit |
| -------------------------- | ----------------- | -------------- | --------------- |
| `PathPolicy`               | T034              | T040           | T040            |
| `ConflictCopyPathPolicy`   | T034              | T041           | T041            |
| `MergePolicy`              | T034              | T042           | T042            |
| `DeleteGuardPort`          | T038              | T054           | T054            |
| `HeldItemChoices`          | T034              | T044           | T044            |
| `RetentionPort`            | T038              | T052           | T052            |
| `ServerStore`              | T038              | T049, T050     | T051            |
| `RestoreEvidencePort`      | T038              | T053           | T053            |
| `CryptoPort`               | T034              | T043           | T043            |
| `AuthPort`                 | T038              | T055           | T055            |
| `DeviceIdentityPort`       | T034              | T044           | T044            |
| `DeviceStore`              | T034              | T045           | T045            |
| `LocalVault`               | T034              | T046           | T046            |
| `ContentHasher`            | T034              | T047           | T047            |
| `DeviceCapabilities`       | T034              | T048           | T048            |
| `DeviceCapabilitiesSource` | T034              | T048           | T048            |
| `StatusSink`               | T034              | T048           | T048            |
| `AlertSink`                | T038              | T056           | T056            |
| `DeviceStateView`          | T038              | T195           | T195            |
| Kernel extension points    | T178              | Not applicable | Not applicable  |

### `repo-checks` checks to tasks

| Check         | Tasks            |
| ------------- | ---------------- |
| `boundaries`  | T010, T011, T012 |
| `licences`    | T013, T014       |
| `trace`       | T015, T072       |
| `dco`         | T016             |
| `seed-budget` | T017             |

---

## Delegation Tiers

| Tier       | Used for                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| **haiku**  | Scaffolding, boilerplate and running checkpoint commands                                                     |
| **sonnet** | Ordinary code: protocol types, codecs, `repo-checks` rules, simple doubles, timers and reporting             |
| **opus**   | Anything touching sync decisions, deletes, merge, paths, recovery, epoch, the simulation harness or security |

### Task ranges

| Phase | Tasks        | Tier   |
| ----- | ------------ | ------ |
| 1     | T001 to T007 | haiku  |
| 1     | T008 to T017 | sonnet |
| 1     | T018         | haiku  |
| 1     | T019         | sonnet |
| 1     | T020         | haiku  |
| 2     | T021 to T023 | sonnet |
| 2     | T024         | haiku  |
| 2     | T025 to T038 | sonnet |
| 2     | T039 to T043 | opus   |
| 2     | T044         | sonnet |
| 2     | T045 to T047 | opus   |
| 2     | T048         | sonnet |
| 2     | T049 to T055 | opus   |
| 2     | T056         | sonnet |
| 2     | T057 to T072 | opus   |
| 2     | T073         | haiku  |
| 3     | T074 to T095 | opus   |
| 3     | T096         | sonnet |
| 3     | T097 to T098 | opus   |
| 3     | T099         | sonnet |
| 3     | T100 to T105 | opus   |
| 3     | T106 to T107 | sonnet |
| 3     | T108 to T113 | opus   |
| 3     | T114         | haiku  |
| 4     | T115         | sonnet |
| 4     | T116 to T119 | opus   |
| 4     | T120         | haiku  |
| 5     | T121 to T137 | opus   |
| 5     | T138         | haiku  |
| 6     | T139 to T148 | opus   |
| 6     | T149         | haiku  |
| 7     | T150 to T164 | opus   |
| 7     | T165         | haiku  |
| 8     | T166 to T176 | opus   |
| 8     | T177         | haiku  |
| 9     | T178 to T191 | opus   |
| 9     | T192         | sonnet |
| 9     | T193         | opus   |
| 9     | T194         | haiku  |
| 10    | T195 to T196 | opus   |
| 10    | T197         | sonnet |
| 10    | T198 to T227 | opus   |
| 10    | T228         | haiku  |
| 11    | T229 to T231 | opus   |
| 11    | T232         | sonnet |
| 11    | T233 to T236 | opus   |
| 11    | T237         | haiku  |
| 12    | T238 to T242 | opus   |
| 12    | T243         | haiku  |
| 13    | T244         | opus   |
| 13    | T245         | sonnet |
| 13    | T246         | opus   |
| 13    | T247         | haiku  |
| 14    | T248 to T258 | opus   |
| 14    | T259 to T260 | sonnet |
| 14    | T261         | haiku  |
| 14    | T262         | opus   |

Totals: 23 haiku, 42 sonnet, 197 opus.

### Independent Opus review

The constitution's review gate requires a fresh reviewer who has not seen the implementation discussion and who tries to break the change. Complete the review below before starting the next phase.

| Phase | Review needed | Focus                                                                                                                                                                |
| ----- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | No            | Fixture tests prove each check rejects a violation                                                                                                                   |
| 2     | Yes           | Doubles against their contracts, conformance kits, driver rules, ghost ledger independence, invariant checkers                                                       |
| 3     | Yes           | Write order, exactly-once effect, decision tables, Table R order and purity, device queue, pull application, intent crash safety, protection of unacknowledged edits |
| 4     | Yes           | Retention timer work and whether the pull scenarios test what they claim                                                                                             |
| 5     | Yes           | Merge flow, stale deletes, delete holds, server-origin changes                                                                                                       |
| 6     | Yes           | Move decisions, folder-move atomicity, path collisions, waiting groups and unacknowledged content in a cycle                                                         |
| 7     | Yes           | Reconcile with no deletes, offers, lineage issue, Table K                                                                                                            |
| 8     | Yes           | Epoch changes, history checks, sync holds, suspension                                                                                                                |
| 9     | Yes           | Fault injection, crash matrix completeness, replay determinism                                                                                                       |
| 10    | Yes           | Crash-safe writes, confirmed removal of held items, whole-vault restore and undo, retention protection, serialised writers                                           |
| 11    | Yes           | Version negotiation, `not-representable`, retried operations across versions                                                                                         |
| 12    | Yes           | Content verification, session binding, vault scoping                                                                                                                 |
| 13    | Yes           | Accuracy of the synced state and the flags                                                                                                                           |
| 14    | Yes           | Planted-fault proof, the full run's evidence, the finished CI workflow                                                                                               |

---

## Notes

- Tasks marked [P] touch different files and have no incomplete dependency
- Every scenario task uses the `scenario()` helper and declares each ID as a string literal
- Stop at each checkpoint and do not start the next phase until its commands pass
- A failing simulation seed becomes a regression seed and schedule in the same change as its fix
- The spec, plan and contracts stay the source of truth; a task never overrides them
