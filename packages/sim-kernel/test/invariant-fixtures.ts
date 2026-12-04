/**
 * A small hand-built world for the invariant checkers. It starts converged: file F at R1 holding
 * C1, on devices A and B. Tests then change the snapshot or the ledger to reach one specific state.
 */
import assert from "node:assert/strict";
import type {
  ContentHash,
  DeviceId,
  EpochId,
  FileId,
  HistoryCheck,
  HoldId,
  JournalEntryKind,
  OperationId,
  Outcome,
  RevisionId,
  RevisionOrigin,
  RevisionRole,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import {
  type DivergedVersion,
  GhostLedger,
  type LedgerOperationKind,
  type UserSave,
} from "#src/ghost/ledger.js";
import type {
  InvariantFinding,
  InvariantId,
  LocalRemoval,
  TrueDevice,
  TrueState,
} from "#src/invariants/types.js";

export type Draft<T> = T extends bigint | number | string | boolean | null
  ? T
  : T extends readonly (infer U)[]
    ? Draft<U>[]
    : { -readonly [K in keyof T]: Draft<T[K]> };

export const h = (name: string): ContentHash => `sha256:${name}` as ContentHash;
export const op = (name: string): OperationId => name as OperationId;
export const rev = (name: string): RevisionId => name as RevisionId;
export const file = (name: string): FileId => name as FileId;
export const path = (name: string): VaultPath => name as VaultPath;
export const hold = (name: string): HoldId => name as HoldId;
export const check = (name: string): HistoryCheck => name as HistoryCheck;

export const E1 = "epoch-1" as EpochId;
export const E2 = "epoch-2" as EpochId;
export const A: DeviceId = "A";
export const B: DeviceId = "B";
export const F = file("F");
export const P = path("notes/a.md");
export const C1 = h("c1");
export const C2 = h("c2");
export const C3 = h("c3");
export const C4 = h("c4");
export const R1 = rev("R1");

export interface CommitSpec {
  readonly op: string;
  readonly rev: string;
  readonly kind: JournalEntryKind;
  readonly hash: ContentHash;
  readonly file?: FileId;
  readonly path?: VaultPath;
  readonly state?: "live" | "deleted";
  readonly origin?: RevisionOrigin;
  readonly role?: RevisionRole;
  readonly seq?: bigint;
  readonly check?: string;
  readonly epoch?: EpochId;
  readonly outcome?: Outcome;
  /** For a conflict copy, the file it is a copy of. */
  readonly conflictCopyOf?: FileId;
}

export class World {
  readonly ledger = new GhostLedger();
  readonly state: Draft<TrueState>;
  #seq = 100n;
  readonly #ordinals = new Map<FileId, number>();

  constructor() {
    this.state = {
      quiescent: true,
      nowMs: 1000,
      server: {
        currentEpoch: E1,
        journal: [],
        revisions: [],
        operationRecords: [],
        blobs: [],
        plainFiles: [],
        plainChanges: [],
        diskFindings: [],
      },
      devices: [this.#emptyDevice(A), this.#emptyDevice(B)],
    };
    this.ledger.recordEpoch(E1);
    this.commit({ op: "O1", rev: "R1", kind: "create", hash: C1 });
    this.syncDevices();
    for (const device of [A, B]) {
      this.ledger.recordSeedFile({ device, path: P, contentHash: C1 });
    }
  }

  #emptyDevice(device: DeviceId): Draft<TrueDevice> {
    return { device, files: [], bindings: [], items: [], queue: [], staged: [], removals: [] };
  }

  dev(name: DeviceId): Draft<TrueDevice> {
    const device = this.state.devices.find((d) => d.device === name);
    assert.ok(device, `device ${name} exists`);
    return device;
  }

  /** Commits one revision to both the ledger and the true state. */
  commit(spec: CommitSpec): void {
    const target = spec.file ?? F;
    const ordinal = (this.#ordinals.get(target) ?? 0) + 1;
    this.#ordinals.set(target, ordinal);
    const seq = (spec.seq ?? this.#seq + 1n) as Seq;
    this.#seq = seq;
    // A commit no device sent stands for the seeded baseline, which the harness itself made.
    if (this.ledger.sentOperation(op(spec.op)) === null)
      this.ledger.identity.seedOperation(op(spec.op));
    const epoch = spec.epoch ?? this.state.server.currentEpoch;
    const at = spec.path ?? P;
    const state = spec.state ?? "live";
    const revision = {
      revisionId: rev(spec.rev),
      file: target,
      ordinal,
      contentHash: spec.hash,
      path: at,
      state,
      origin: spec.origin ?? ("device" as const),
      role: spec.role ?? ("current" as const),
    };
    const checkValue = check(spec.check ?? `check-${seq}-${spec.rev}`);
    this.ledger.recordCommit({
      epoch,
      seq,
      check: checkValue,
      kind: spec.kind,
      operationId: op(spec.op),
      revisions: [{ ...revision, conflictCopyOf: spec.conflictCopyOf ?? null }],
      plainChangePaths: [at],
    });
    const server = this.state.server;
    server.revisions.push({
      ...revision,
      entryKind: spec.kind,
      seq,
      epoch,
      operationId: op(spec.op),
    });
    server.journal.push({
      epoch,
      seq,
      check: checkValue,
      kind: spec.kind,
      operationId: op(spec.op),
    });
    server.operationRecords.push({
      operationId: op(spec.op),
      outcome: spec.outcome ?? "committed",
    });
    if (!server.blobs.some((b) => b.contentHash === spec.hash)) {
      server.blobs.push({ contentHash: spec.hash, readable: true, bytesHash: spec.hash });
    }
    server.plainFiles = server.plainFiles.filter((f) => f.path !== at);
    if (state === "live")
      server.plainFiles.push({ path: at, kind: "file", contentHash: spec.hash });
  }

  /** Makes every device match the server's live files. */
  syncDevices(): void {
    const latest = new Map<FileId, Draft<TrueState>["server"]["revisions"][number]>();
    for (const revision of this.state.server.revisions) latest.set(revision.file, revision);
    const live = [...latest.values()].filter((r) => r.state === "live");
    for (const device of this.state.devices) {
      device.files = live.map((r) => ({ path: r.path, contentHash: r.contentHash }));
      device.bindings = live.map((r) => ({
        file: r.file,
        path: r.path,
        baseHash: r.contentHash,
      }));
    }
  }

  /** Records a user's edit on a device, up to and including its send. */
  userEdit(device: DeviceId, id: string, hash: ContentHash, base: RevisionId, from: ContentHash) {
    this.ledger.recordUserSave({
      device,
      path: P,
      contentHash: hash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
    this.ledger.recordVaultRead({ device, path: P, contentHash: hash });
    this.ledger.recordOperationSent({
      device,
      operationId: op(id),
      kind: "edit",
      file: F,
      path: P,
      base,
      contentHash: hash,
    });
  }

  /** A complete, acknowledged edit from a device. */
  edit(
    device: DeviceId,
    id: string,
    revName: string,
    hash: ContentHash,
    base: RevisionId,
    from: ContentHash,
  ) {
    this.userEdit(device, id, hash, base, from);
    this.commit({ op: id, rev: revName, kind: "edit", hash });
    this.decide(device, id, "edit", "committed", { base, hash, revisions: [rev(revName)] });
    this.acknowledge(device, id, "committed", rev(revName), hash);
  }

  decide(
    device: DeviceId | null,
    id: string,
    kind: LedgerOperationKind,
    outcome: Outcome,
    extra: {
      base?: RevisionId | null;
      hash?: ContentHash | null;
      revisions?: readonly RevisionId[];
      file?: FileId | null;
      path?: VaultPath | null;
      holdId?: HoldId | null;
      epoch?: EpochId;
    } = {},
  ) {
    return this.ledger.recordServerDecision({
      device,
      operationId: op(id),
      kind,
      outcome,
      file: extra.file === undefined ? F : extra.file,
      path: extra.path === undefined ? P : extra.path,
      contentHash: extra.hash ?? null,
      base: extra.base ?? null,
      epoch: extra.epoch ?? this.state.server.currentEpoch,
      holdId: extra.holdId ?? null,
      revisions: extra.revisions ?? [],
    });
  }

  acknowledge(
    device: DeviceId,
    id: string,
    outcome: Outcome,
    revision: RevisionId,
    hash: ContentHash,
    extra: {
      revisionHash?: ContentHash;
      deviceVersionHash?: ContentHash;
      heldEpoch?: EpochId;
    } = {},
  ) {
    return this.ledger.recordAcknowledgement({
      device,
      operationId: op(id),
      outcome,
      epoch: this.state.server.currentEpoch,
      heldEpoch: extra.heldEpoch ?? this.state.server.currentEpoch,
      revision,
      queuedHash: hash,
      revisionHash: extra.revisionHash ?? hash,
      deviceVersionHash: extra.deviceVersionHash ?? null,
    });
  }

  /** A user's delete on a device, up to and including its send. */
  userDelete(device: DeviceId, id: string, base: RevisionId, localHash: ContentHash = C1) {
    this.ledger.recordUserDelete({ device, path: P, localHash });
    this.ledger.recordOperationSent({
      device,
      operationId: op(id),
      kind: "delete",
      file: F,
      path: P,
      base,
      contentHash: null,
    });
  }

  /** A complete committed delete of F, with the plain file removed. */
  delete(device: DeviceId, id: string, revName: string, base: RevisionId, hash: ContentHash = C1) {
    this.userDelete(device, id, base, hash);
    this.commit({ op: id, rev: revName, kind: "delete", hash, state: "deleted" });
    this.decide(device, id, "delete", "committed", { base, revisions: [rev(revName)] });
  }

  /** The user's latest save of this content on a device. */
  saveOf(device: DeviceId, hash: ContentHash): UserSave | null {
    const saves = this.ledger.log.saves.filter(
      (save) => save.device === device && save.contentHash === hash,
    );
    return saves[saves.length - 1] ?? null;
  }

  /** The device's durable queue took this version, which it had read. */
  recordEdit(device: DeviceId, hash: ContentHash, id: string = `Q-${hash}`): void {
    this.ledger.recordEditRecorded({
      device,
      operationId: op(id),
      contentHash: hash,
      target: { file: F },
    });
  }

  /** The content diverged from the server for this cause. */
  diverged(device: DeviceId, hash: ContentHash, cause: DivergedVersion["cause"]): void {
    const save = this.saveOf(device, hash);
    this.ledger.recordDivergedVersion({
      device,
      version: save === null ? null : { logical: save.logical, version: save.version },
      contentHash: hash,
      cause,
    });
  }

  /** The device read a user's version of F and sent it as a conflict copy of F. */
  sendConflictCopy(device: DeviceId, id: string, hash: ContentHash, base: RevisionId): void {
    this.ledger.recordVaultRead({ device, path: P, contentHash: hash });
    this.ledger.recordOperationSent({
      device,
      operationId: op(id),
      kind: "conflict-copy",
      file: F,
      path: null,
      base,
      contentHash: hash,
    });
  }

  /** A device's removal of a local file, stamped now. */
  removal(
    device: DeviceId,
    removedPath: VaultPath,
    hash: ContentHash,
    extra: Partial<Pick<LocalRemoval, "logical" | "serverBytes">> = {},
  ): void {
    this.dev(device).removals.push({
      at: this.ledger.stamp(),
      path: removedPath,
      contentHash: hash,
      logical: extra.logical ?? this.ledger.identity.occupant(device, removedPath)?.logical ?? null,
      serverBytes: extra.serverBytes ?? { contentHash: hash, readable: true, bytesHash: hash },
    });
  }

  /** A held-local outcome for `heldPath` on a device, with the file left in place. */
  heldItem(device: DeviceId, id: string, heldPath: VaultPath, hash: ContentHash): void {
    this.decide(device, id, "reconcile-offer", "held-local", {
      file: null,
      path: heldPath,
      hash,
    });
    const target = this.dev(device);
    target.files.push({ path: heldPath, contentHash: hash });
    target.items.push({ kind: "held", path: heldPath, file: null, contentHash: hash });
  }

  /** The explicit choice and the server's confirmation that make a held removal legitimate. */
  confirmRemoval(device: DeviceId, heldPath: VaultPath, hash: ContentHash, pinnedUntilMs = 5000) {
    this.ledger.recordRemoveLocalCopyChoice({ device, path: heldPath, contentHash: hash });
    this.ledger.recordHeldConfirmation({
      device,
      contentHash: hash,
      epoch: this.state.server.currentEpoch,
      answer: "held",
      pinnedUntilMs,
    });
  }
}

export function assertClean(findings: readonly InvariantFinding[]): void {
  assert.deepEqual(findings, []);
}

/** Asserts that the named clause of the named invariant fired, with a useful reason. */
export function assertFinding(
  findings: readonly InvariantFinding[],
  invariant: InvariantId,
  clause: string,
  reason: RegExp,
): void {
  const hit = findings.find((f) => f.invariant === invariant && f.clause === clause);
  assert.ok(hit, `expected ${invariant} ${clause}, got ${JSON.stringify(findings)}`);
  assert.match(hit.message, reason);
}
