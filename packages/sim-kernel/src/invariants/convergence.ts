/**
 * INV-1 (all devices converge), INV-2 (no acknowledged edit is lost) and INV-10 (diverged versions
 * stay reachable), from simulation-kernel section 5.
 *
 * Every exemption in INV-1 needs two things: the device reports the item, and the ledger recorded a
 * cause for exactly that item on exactly that device. A report alone never exempts anything.
 */
import type {
  ContentHash,
  DeviceId,
  EpochId,
  FileId,
  RevisionId,
  VaultPath,
} from "@obsidockd/protocol";
import {
  type Acknowledgement,
  type DiskMutation,
  type DivergedVersion,
  type ExemptionCause,
  type FileLimitCause,
  type GhostLedger,
  isAcknowledgingOutcome,
  isValidAcknowledgement,
  type LogicalFileId,
  pathRuleCovers,
  type RemoveLocalCopyChoice,
  type RollbackHolder,
  type RollbackRecord,
  type SelectiveSyncCause,
  type UserDelete,
  type UserSave,
  type VersionRef,
} from "../ghost/ledger.js";
import { type Memo, NO_MEMO } from "../memo.js";
import {
  carriedHereUnderStandingRule,
  movedThereInReconcile,
  movedUnderStandingRule,
  unboundByReconcileUnderRule,
} from "./carried-under-rule.js";
import {
  acknowledgedDuties,
  blobProblem,
  copyDeleteAsk,
  familyCacheForCheck,
  familyOfVersion,
  familyReachabilityProblem,
  finding,
  indexServer,
  justifyHeldRemoval,
  latestRevisions,
  liveFiles,
  reachabilityProblem,
  removalsInOrder,
  retentionExempts,
  type ServerIndex,
  userSaveOf,
  versionLossExempt,
} from "./shared.js";
import type {
  InvariantFinding,
  ReportedItem,
  ReportedItemKind,
  TrueDevice,
  TrueDiskFinding,
  TrueLocalFile,
  TruePlainChange,
  TrueRevision,
  TrueState,
} from "./types.js";

type DivergenceKind =
  /** A live server file the device has no binding for. */
  | "unbound-live"
  /** A binding whose local file is not there. */
  | "local-absent"
  /** A binding at a path other than the server's. */
  | "path"
  /** A binding whose local content or recorded hash differs from the server's. */
  | "content"
  /** A binding to a file the server does not have live. */
  | "bound-not-live"
  /** A local file that no binding covers. */
  | "unbound-local";

interface Divergence {
  readonly kind: DivergenceKind;
  readonly file: FileId | null;
  readonly path: VaultPath;
  readonly detail: string;
}

/** Which reported items can explain each kind of difference. */
const ITEM_KINDS_FOR: Readonly<Record<DivergenceKind, readonly ReportedItemKind[]>> = {
  "unbound-live": ["blocked", "missing", "quarantine", "placeholder", "excluded"],
  "local-absent": ["blocked", "missing", "quarantine", "placeholder", "excluded"],
  path: ["blocked", "quarantine", "placeholder", "excluded"],
  content: ["blocked", "quarantine", "placeholder", "excluded"],
  "bound-not-live": ["blocked"],
  "unbound-local": ["blocked", "held", "quarantine", "excluded", "kept-copy"],
};

function deviceDivergences(state: TrueState, device: TrueDevice): Divergence[] {
  const out: Divergence[] = [];
  const live = liveFiles(state.server);
  const liveIds = new Set(live.map((revision) => revision.file));
  const boundPaths = new Set(device.bindings.map((binding) => binding.path));

  for (const server of live) {
    const binding = device.bindings.find((b) => b.file === server.file);
    if (binding === undefined) {
      out.push({
        kind: "unbound-live",
        file: server.file,
        path: server.path,
        detail: `live file ${server.file} at ${server.path} has no binding`,
      });
      continue;
    }
    if (binding.path !== server.path) {
      out.push({
        kind: "path",
        file: server.file,
        path: binding.path,
        detail: `file ${server.file} is at ${binding.path} but the server has ${server.path}`,
      });
    }
    const local = device.files.find((f) => f.path === binding.path);
    if (local === undefined) {
      out.push({
        kind: "local-absent",
        file: server.file,
        path: binding.path,
        detail: `file ${server.file} has a binding but no local file at ${binding.path}`,
      });
    } else if (local.contentHash !== server.contentHash) {
      out.push({
        kind: "content",
        file: server.file,
        path: binding.path,
        detail: `file ${server.file} holds ${local.contentHash} but the server has ${server.contentHash}`,
      });
    } else if (binding.baseHash !== server.contentHash) {
      out.push({
        kind: "content",
        file: server.file,
        path: binding.path,
        detail: `file ${server.file} records base ${binding.baseHash} but the server has ${server.contentHash}`,
      });
    }
  }

  for (const binding of device.bindings) {
    if (liveIds.has(binding.file)) continue;
    out.push({
      kind: "bound-not-live",
      file: binding.file,
      path: binding.path,
      detail: `file ${binding.file} is bound at ${binding.path} but is not live on the server`,
    });
  }

  for (const local of device.files) {
    if (boundPaths.has(local.path)) continue;
    out.push({
      kind: "unbound-local",
      file: null,
      path: local.path,
      detail: `local file ${local.path} holding ${local.contentHash} has no binding`,
    });
  }
  return out;
}

function causeNames(
  cause: { readonly file: FileId | null; readonly path: VaultPath | null },
  item: ReportedItem,
): boolean {
  if (cause.file !== null && item.file !== null) return cause.file === item.file;
  return cause.path === item.path;
}

/**
 * Whether this cause explains this difference. A refused path explains a path difference and the
 * content the server refused, and nothing else. In particular a refused move, which carries no
 * content, never explains different content.
 */
function causeExplains(
  cause: ExemptionCause,
  divergence: Divergence,
  local: TrueLocalFile | undefined,
  occupied: boolean,
): boolean {
  if (cause.kind !== "path-outcome" && cause.kind !== "not-representable") return true;
  if (occupied) return true;
  if (cause.contentHash === null) return divergence.kind === "path";
  return local === undefined || local.contentHash === cause.contentHash;
}

/**
 * A standing refusal naming this very file explains its content difference too, in a tight form
 * (2026-11-22, seed 910). Under owner decision B2 only an acknowledged delete, move or folder move
 * ends the refusal, so until then the device records no edit of the file (its blocked item stands
 * for the path) and applies no other device's change to it. Only when the local bytes at the
 * binding's path are a version the user saved there on this device after the refusal, or the
 * server's current revision of the file was committed after the refusal.
 */
function refusedFileDiverged(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  cause: ExemptionCause,
  divergence: Divergence,
): boolean {
  if (cause.kind !== "path-outcome" && cause.kind !== "not-representable") return false;
  if (divergence.kind !== "content" || cause.file === null || cause.file !== divergence.file) {
    return false;
  }
  const local = device.files.find((f) => f.path === divergence.path);
  const savedAfter = ledger
    .versions(device.device)
    .some(
      (save) =>
        local !== undefined &&
        save.at > cause.at &&
        save.contentHash === local.contentHash &&
        (save.path === local.path || userMovedTo(ledger, device.device, save, local.path)),
    );
  if (savedAfter) return true;
  if (savedWhileMoveRecorded(ledger, device, cause.file, cause.at, local)) return true;
  if (movedOntoRefused(ledger, device, cause.file, cause.at, local)) return true;
  const server = live.find((revision) => revision.file === divergence.file);
  const committed = server === undefined ? null : ledger.revision(server.revisionId);
  if (committed === null) return false;
  if (committed.commitAt > cause.at) return true;
  return heldBackByQueuedMove(ledger, device, cause.file, cause.at, divergence, committed);
}

/**
 * Decision F2 (user-choices seed 778): after the refusal the user moved a file onto the refused path, a
 * move the device never took in, and the ledger places it there as the refused file, which left the
 * path unseen before. The bytes are held back like a later save of that file (FR-044). Only the version
 * that move left there, with exactly the local bytes, standing at the path now.
 */
function movedOntoRefused(
  ledger: GhostLedger,
  device: TrueDevice,
  file: FileId,
  refusedAt: number,
  local: TrueLocalFile | undefined,
): boolean {
  if (local === undefined) return false;
  const { identity } = ledger;
  const own = identity.linkOf(file);
  const there = identity.occupant(device.device, local.path);
  if (own === null || there === null) return false;
  if (identity.canonical(there.logical) !== identity.canonical(own)) return false;
  const version = identity.version(there.version);
  return (
    version !== null &&
    version.at > refusedAt &&
    version.contentHash === local.contentHash &&
    identity.movedOntoFrom(there.version) !== null
  );
}

/**
 * Decision BA (reworded 2026-11-28; seed 950): a save of the refused file made after the device
 * recorded (queued) the user's move of it, and before the refusal, is held back like any later
 * save of that file (FR-044): from the recording the device treats the file as having a move in
 * progress. The save is of the file's own logical file, its bytes are the local file's, and it lies
 * at the local path or was taken there by the user's own moves. A save made before the move was
 * recorded is not covered.
 */
function savedWhileMoveRecorded(
  ledger: GhostLedger,
  device: TrueDevice,
  file: FileId,
  refusedAt: number,
  local: TrueLocalFile | undefined,
): boolean {
  if (local === undefined) return false;
  const recorded = ledger.moveRecordedBefore(device.device, file, refusedAt);
  const logical = ledger.identity.linkOf(file);
  if (recorded === null || logical === null) return false;
  const own = ledger.identity.canonical(logical);
  return ledger
    .versions(device.device)
    .some(
      (save) =>
        save.at > recorded &&
        save.at < refusedAt &&
        ledger.identity.canonical(save.logical) === own &&
        save.contentHash === local.contentHash &&
        (save.path === local.path || userMovedTo(ledger, device.device, save, local.path)),
    );
}

/**
 * Seed 289: whether the user moved the file this save made, on this device, from the path it was
 * saved at to `target`, by their own moves in the order they made them. Each move must be the
 * user's own (the harness recorded it), of the saved logical file, one the device took in, made
 * after the save, and start where the file then lay. A move the device made itself, a move of
 * another logical file, or a chain that ends elsewhere leads nowhere.
 */
function userMovedTo(
  ledger: GhostLedger,
  device: DeviceId,
  save: { readonly at: number; readonly path: VaultPath; readonly logical: LogicalFileId },
  target: VaultPath,
): boolean {
  const saved = ledger.identity.canonical(save.logical);
  let at = save.path;
  for (const move of ledger.log.moves) {
    if (move.device !== device || move.at <= save.at || move.logical === null) continue;
    if (move.fromPath !== at || ledger.identity.canonical(move.logical) !== saved) continue;
    if (ledger.isUnobserved(move)) continue;
    at = move.toPath;
  }
  return at === target;
}

/**
 * Owner decision B2, seed 0: the server's revision was committed after the device recorded the
 * refused move and before the server refused it, and the device never held it. The queued move
 * came first, so the device could not fetch it then, and the standing refusal stops the fetch
 * now. The local bytes are then the file's own base: a revision of the file committed before
 * the move was recorded.
 */
function heldBackByQueuedMove(
  ledger: GhostLedger,
  device: TrueDevice,
  file: FileId,
  refusedAt: number,
  divergence: Divergence,
  committed: { readonly commitAt: number; readonly contentHash: string },
): boolean {
  const recorded = ledger.moveRecordedBefore(device.device, file, refusedAt);
  if (recorded === null || committed.commitAt <= recorded) return false;
  if (ledger.identity.heldContent(device.device, committed.contentHash as never)) return false;
  const local = device.files.find((f) => f.path === divergence.path);
  if (local === undefined) return false;
  return ledger
    .lineOf(file)
    .some((revision) => revision.contentHash === local.contentHash && revision.commitAt < recorded);
}

/**
 * Checker audit D, finding 1: whether the user deleted this file on this device, in a delete the
 * device took in, and the server has seen nothing of the file since. The harness records the delete
 * (a user action on the vault double) and the commits of the file's line. A device that held the file
 * and was told to delete it owes the server that delete, so the file is not one it merely waits to
 * place. A revision committed after the delete stands for a delete the reconcile discarded (FR-068).
 * A delete of this file that the device sent afterwards and the server answered `delete-stale` is
 * not owed: the file lives on and is fetched again (Table O), and every revision that made the
 * delete stale may be older than the user's delete, not yet pulled then (seeds 2615, 2713).
 */
function deleteNeverSent(ledger: GhostLedger, device: TrueDevice, file: FileId): boolean {
  const logical = ledger.identity.linkOf(file);
  if (logical === null) return false;
  const line = ledger.lineOf(file);
  return ledger.log.deletes.some(
    (d) =>
      d.device === device.device &&
      d.logical !== null &&
      ledger.identity.canonical(d.logical) === logical &&
      !ledger.isUnobserved(d) &&
      line.every((revision) => revision.commitAt < d.at) &&
      !answeredStale(ledger, d, file) &&
      !sentToCopy(ledger, d) &&
      !offeredAsCopyBefore(ledger, d) &&
      !deletedBeforeHeldAgain(ledger, d, line),
  );
}

/**
 * Whether this device sent a delete of `file` after the user's, and the server answered it
 * `delete-stale` while its line of the file had indeed gone on from the base the delete names.
 */
function answeredStale(ledger: GhostLedger, ask: UserDelete, file: FileId): boolean {
  const { log } = ledger;
  return log.sent.some(
    (sent) =>
      sent.kind === "delete" &&
      sent.device === ask.device &&
      sent.file === file &&
      sent.at > ask.at &&
      log.decisions.some(
        (d) =>
          d.device === ask.device &&
          d.operationId === sent.operationId &&
          d.outcome === "delete-stale" &&
          ledger.lineOf(file).findLast((r) => r.commitAt < d.at)?.revisionId !== sent.base,
      ),
  );
}

/**
 * FR-068, FR-073 (user-choices seed 698): the device's reconcile offer at the deleted path, of exactly the
 * bytes the user then deleted, was answered `conflict-copy` before that: the local file was the copy's
 * from then on, so the delete was none of the file the ledger keeps it under.
 */
function offeredAsCopyBefore(ledger: GhostLedger, ask: UserDelete): boolean {
  const { log } = ledger;
  return log.acknowledgements.some((ack) => {
    if (ack.device !== ask.device || ack.outcome !== "conflict-copy" || ack.at >= ask.at) {
      return false;
    }
    const offer = log.sent.find((s) => s.operationId === ack.operationId);
    return (
      offer?.device === ask.device &&
      offer.kind === "reconcile-offer" &&
      offer.path === ask.path &&
      offer.contentHash === ask.localHash
    );
  });
}

/**
 * FR-045, FR-066, FR-068 (seed 686): the user deleted a local file while a cold-start reconcile of
 * that device was open, before the reconcile offered it and before the device held any content of
 * the server file again. The reconcile knows the server file only from the manifest, as a file it
 * does not hold, so there is no base a delete could name and none is sent; the file is downloaded
 * like any other manifest file missing locally. All from the harness's records: the last start of a
 * reconcile of this device before the delete has no finish before it; from that start to the delete
 * the local file held no content of the server file's line (no save there carried or replaced one,
 * and the bytes deleted are none), so nothing bound it by hash; the device staged no such content,
 * so none was downloaded; and the device sent no offer at the path, whose answer could have bound
 * it (decisions AL and AS).
 */
function deletedBeforeHeldAgain(
  ledger: GhostLedger,
  ask: UserDelete,
  line: readonly { readonly contentHash: ContentHash }[],
): boolean {
  const { log } = ledger;
  const start = log.reconcileStarts.findLast((r) => r.device === ask.device && r.at < ask.at);
  if (start === undefined) return false;
  const during = (e: { readonly device: DeviceId; readonly at: number }) =>
    e.device === ask.device && e.at > start.at && e.at < ask.at;
  if (log.reconcileFinishes.some(during)) return false;
  const own = new Set<ContentHash>(line.map((revision) => revision.contentHash));
  const known = (hash: ContentHash | null) => hash !== null && own.has(hash);
  if (ask.localHash === null || known(ask.localHash)) return false;
  if (log.contentStaged.some((s) => during(s) && known(s.contentHash))) return false;
  if (log.sent.some((s) => during(s) && s.path === ask.path)) return false;
  return !log.saves.some(
    (s) =>
      during(s) &&
      s.path === ask.path &&
      (known(s.contentHash) || known(s.derivedFromHash) || known(s.priorLocalHash)),
  );
}

/**
 * FR-030, owner decision G (seeds 33 and 422): a user delete queued behind a conflict copy follows the
 * copy, so the device sends it as the copy's delete, not the original's. The delete was sent when
 * this device sent a delete of another file after it that the checker's own copy trace
 * (`copyDeleteAsk`, the INV-3 trace) follows back to this user delete. The device then holds none
 * of the original's content, and it is fetched again like any file it never held.
 */
function sentToCopy(ledger: GhostLedger, ask: UserDelete): boolean {
  return ledger.log.sent.some(
    (sent) =>
      sent.kind === "delete" &&
      sent.device === ask.device &&
      sent.at > ask.at &&
      copyDeleteAsk(ledger, sent) === ask,
  );
}

/**
 * Whether the differing file is one the device holds no content of and waits to place at the path
 * the server gives it. Only that can be the occupation's doing: a file with no binding, or a binding
 * that holds no content, whatever base it records, since a device may not rewrite the base of a file
 * it holds none of (FR-050 rule 2a; data-model 3.2, FR-052; seed 238). A binding the
 * device once held, a binding at another path than the server's, and a binding of a file the server
 * does not have live are never explained by another file sitting at the path. Nor is a file whose
 * user delete the device took in and never sent (`deleteNeverSent`).
 */
function waitsForPath(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  divergence: Divergence,
): boolean {
  const server = live.find((revision) => revision.file === divergence.file);
  if (server === undefined || server.path !== divergence.path) return false;
  if (divergence.file !== null && deleteNeverSent(ledger, device, divergence.file)) return false;
  if (divergence.kind === "unbound-live") return true;
  // Only `content` and `local-absent` remain here: a `path` difference is at the binding's path, which
  // is not the server's, and `bound-not-live` and `unbound-local` have no live server file.
  return device.bindings.some(
    (b) => b.file === divergence.file && b.path === divergence.path && b.unheld === true,
  );
}

/**
 * True when the blocked item is another file's, bound on the device at the very path where the
 * difference is, and the differing file only waits for that path (`waitsForPath`). The refused file
 * then occupies the path the server gives the differing file, so the device cannot place that file
 * there until the user's fix frees it (FR-044, FR-050 rule 2a).
 */
function occupiedBy(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  // An item that names no file matches no binding, so it never occupies a path here.
  return (
    item.kind === "blocked" &&
    item.file !== divergence.file &&
    item.path === divergence.path &&
    device.bindings.some((b) => b.file === item.file && b.path === item.path) &&
    waitsForPath(ledger, live, device, divergence)
  );
}

/**
 * The paths a waiting item's file waits for, in order: its own `targetPath`, then, while the file
 * the device keeps bound at that path is itself one that waits and reports its own item there
 * with a `targetPath`, that file's target, and so on (seeds 191, 529). Each step is taken only
 * when the server has the waiting file at the target and the kernel's own record of the device's
 * disk holds a file there. A file that waits for a path held by a file that waits cannot be
 * placed before that one, so it waits for the same refusal at the end of the chain; the device
 * resolves nothing here on its own, since the refused file needs the user's fix (FR-044). A
 * chain that comes back to a file already on it ends there, so a cycle reaches no refusal.
 */
function waitedPaths(
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
): readonly VaultPath[] {
  const paths: VaultPath[] = [];
  const seen = new Set<FileId>();
  let current: ReportedItem | undefined = item;
  while (current !== undefined) {
    const waiting: FileId | null = current.file;
    const target: VaultPath | null = current.targetPath ?? null;
    if (target === null || waiting === null || seen.has(waiting)) break;
    seen.add(waiting);
    if (live.find((revision) => revision.file === waiting)?.path !== target) break;
    if (!device.files.some((f) => f.path === target)) break;
    paths.push(target);
    current = device.items.find(
      (next) =>
        next.kind === "blocked" &&
        next.path === target &&
        next.file !== null &&
        next.file !== waiting &&
        (next.targetPath ?? null) !== null &&
        device.bindings.some((b) => b.file === next.file && b.path === target),
    );
  }
  return paths;
}

/**
 * Checker audit D, finding 3: what an occupied target explains of the waiting file itself. The
 * target only stops the device placing the file there, so the file's own path difference is
 * explained, and its content difference only when the local bytes are ones the file's line of
 * revisions holds (it waits, behind the target, with an older revision of its own) or ones the user
 * saved of this very file on this device. A file lost from the disk, and bytes of neither kind, are
 * not the target's doing. Two cases carry no content of the waiting file at all, so its difference
 * there is not its own: a binding the device never held (rule 2a), and a path whose bytes are the
 * base of another live file the device binds there (data-model 3.2 `localOrder`).
 */
function waitingExplains(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  if (divergence.kind === "path") return true;
  if (item.file === null) return false;
  // Rule 2a (FR-050, decision B): the device made this binding, holding no content of the file and
  // never acknowledged, because a local file of another file occupied the path. The bytes there are
  // the occupier's and keep its own duties; the waiting file has nothing on this disk to lose, so
  // neither those bytes nor their absence are its difference (seeds 2, 73 and 30 more). The bytes
  // must be ones the harness saw a user save as another logical file, on any device: bytes nobody
  // saved are still judged below.
  const neverHeld = device.bindings.some(
    (b) => b.file === item.file && b.path === divergence.path && b.unheld === true,
  );
  if (divergence.kind === "local-absent") return neverHeld;
  if (divergence.kind !== "content") return false;
  const local = device.files.find((f) => f.path === divergence.path);
  if (local === undefined) return false;
  const own = ledger.identity.linkOf(item.file);
  if (
    neverHeld &&
    ledger.log.saves.some(
      (save) =>
        save.contentHash === local.contentHash &&
        save.logical !== null &&
        (own === null || ledger.identity.canonical(save.logical) !== own),
    )
  ) {
    return true;
  }
  // Data-model 3.2 `localOrder`: another binding names the same path, its file is live on the
  // server and the local bytes are its base, so they are that file's content, held at the path the
  // waiting file shares with it; they are not the waiting file's (seed 21, as seed 360 for a missing
  // item in `missingUnderAnotherFile`). Bytes no binding at the path accounts for are still judged.
  if (
    device.bindings.some(
      (b) =>
        b.file !== item.file &&
        b.path === divergence.path &&
        b.baseHash === local.contentHash &&
        live.some((revision) => revision.file === b.file),
    )
  ) {
    return true;
  }
  if (ledger.lineOf(item.file).some((revision) => revision.contentHash === local.contentHash)) {
    return true;
  }
  const logical = ledger.identity.linkOf(item.file);
  return (
    logical !== null &&
    ledger
      .versions(device.device)
      .some(
        (save) =>
          save.contentHash === local.contentHash &&
          ledger.identity.canonical(save.logical) === logical,
      )
  );
}

/**
 * True when the cause is a path outcome at the item's `targetPath` for the local file the device
 * keeps there, and the server has the item's file at that path. The kept file then occupies the
 * path the item's file waits for, and the item reports it (rule 2a, FR-049, owner decision of
 * 2026-11-22). It explains the item's own file, and a file never held that waits for the item's
 * path (`occupiedBy`), for which the item's file is the occupying file. The same holds when the
 * file kept at the target itself waits, with its own item, for the path the refused file keeps,
 * at any depth (`waitedPaths`). Decision BA: the cause may instead name the file bound at a waited
 * path, whatever path the cause itself carries.
 *
 * Seed 2289: the file kept at a waited path may also be a held item's (FR-074). The server answered
 * the device's offer of it `held-local`, so the device keeps it, sends nothing for it and never
 * overwrites it, and a server file later moved to that path cannot be placed until the user decides
 * about the held file. The cause is then that `held-local` outcome, of the current epoch (`epoch`),
 * at a waited path, while the kernel's own record of the disk holds exactly the held bytes there and
 * the device reports the held item. The caller asks that the outcome still stands (`causeInForce`).
 */
function occupiesTarget(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
  cause: ExemptionCause,
  epoch: EpochId,
): boolean {
  if ((item.targetPath ?? null) === null) return false;
  if (cause.kind !== "path-outcome" && cause.kind !== "held-local") return false;
  if (
    divergence.file !== null &&
    divergence.file === item.file &&
    !waitingExplains(ledger, live, device, item, divergence)
  ) {
    return false;
  }
  if (divergence.file !== item.file && !occupiedBy(ledger, live, device, item, divergence))
    return false;
  const waited = waitedPaths(live, device, item);
  if (cause.kind === "held-local") {
    const { path, contentHash } = cause;
    const heldHere = (at: { readonly path: VaultPath; readonly contentHash: ContentHash | null }) =>
      at.path === path && at.contentHash === contentHash;
    return (
      cause.epoch === epoch &&
      waited.includes(path) &&
      device.files.some(heldHere) &&
      device.items.some((held) => held.kind === "held" && heldHere(held))
    );
  }
  if (waited.includes(cause.path as VaultPath)) {
    return (
      cause.file === null ||
      device.bindings.some((b) => b.file === cause.file && b.path === cause.path)
    );
  }
  // Decision BA (seeds 641, 453): a refused move's item stays at the refused path when the user
  // moves the file again and that move is answered move-stale, so the cause's path is no longer
  // where the file stands. The cause names the file that stands, bound, at a waited path.
  const named = cause.file;
  return (
    named !== null &&
    named !== item.file &&
    waited.some((at) => device.bindings.some((b) => b.file === named && b.path === at))
  );
}

/** A file at `local` stops a write at `target`: a file under a file, or a file over a folder. */
function obstructs(local: VaultPath, target: VaultPath): boolean {
  return target.startsWith(`${local}/`) || local.startsWith(`${target}/`);
}

/**
 * True when FR-049's local obstacle stands for the item: the item names a live server file the
 * device has not placed, at the server's path for it, and the kernel's own record of the device's
 * disk (the vault double, never the device's report) holds a file at an ancestor of that path or
 * under it. It is judged afresh at each check, so it ends as soon as the obstacle file is gone. It
 * explains only the server file's absence: the obstacle file keeps every duty of its own. Paths
 * compare exactly as the vault double compares them when it refuses the write. A file at the very
 * path is not this cause: rule 2a's occupied path (`occupiesTarget`) and path outcomes decide that.
 */
function localObstacleStands(
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  if (divergence.kind !== "unbound-live" && divergence.kind !== "local-absent") return false;
  if ((item.targetPath ?? null) !== null) return false;
  if (item.file === null || item.file !== divergence.file) return false;
  const server = live.find((revision) => revision.file === divergence.file);
  if (server === undefined || server.path !== divergence.path || item.path !== server.path) {
    return false;
  }
  return device.files.some((f) => obstructs(f.path, server.path));
}

/**
 * Checker audit D, finding 2: a refusal that names a file and a path explains the path difference
 * of that file only while the file is bound at the refused path, or after the user's later move of
 * it, to where it is bound, was sent and answered `move-stale` (decision BA). A move the device
 * never sent leaves the server's file where it was, and the stale item cannot excuse that. The
 * harness holds both records: the operation as sent on the wire and the server's decision. The
 * other way is the device's own move following a revival (`followedRevival`).
 */
function refusedFileStandsAway(
  ledger: GhostLedger,
  device: TrueDevice,
  cause: ExemptionCause,
  divergence: Divergence,
): boolean {
  if (cause.kind !== "path-outcome" && cause.kind !== "not-representable") return true;
  if (divergence.kind !== "path" || cause.file === null || cause.file !== divergence.file) {
    return true;
  }
  // The path the device sent the refused move to is the harness's own record; the decision's path is
  // the machine's word. A refusal whose operation the ledger never saw sent is not judged here.
  const refused = ledger.sentOperation(cause.operationId);
  if (refused === null || refused.device !== device.device) return true;
  const refusedAt =
    refused.kind === "folder-move"
      ? refused.members.find((m) => m.file === cause.file)?.toPath
      : refused.path;
  if (refusedAt === undefined || refusedAt === null || refusedAt === divergence.path) return true;
  if (followedRevival(ledger, device, cause.file, cause.at, refusedAt, divergence.path))
    return true;
  return ledger.log.decisions.some((d) => {
    if (d.at <= cause.at || d.device !== device.device || d.outcome !== "move-stale") return false;
    const sent = ledger.sentOperation(d.operationId);
    if (sent === null || sent.device !== device.device) return false;
    if (sent.kind === "move") return sent.file === cause.file && sent.path === divergence.path;
    return (
      sent.kind === "folder-move" &&
      sent.members.some((m) => m.file === cause.file && m.toPath === divergence.path)
    );
  });
}

/**
 * FR-041 with FR-044 (seeds 1122, 1420, 2380, 2529): the server answered an edit of the file
 * `revived` and named `at` as its current path, so the device moved the local file there from the
 * path the user had moved it to, while the user's move there was still queued; that move was then
 * refused, and a refusal leaves the local file untouched. All from the harness's records: this
 * device's local move from the refused path to `at`, before the refusal; before that move, an
 * acknowledgement `revived` to this device of a revision of that local file's server file at `at`;
 * and the local file stands at `at` since, moved on by no one, or left it by a user delete the
 * device never took in and reports it missing there (FR-119). The user's queued move may have
 * followed a conflict copy (FR-030), which names another server file of the same local file.
 */
function followedRevival(
  ledger: GhostLedger,
  device: TrueDevice,
  file: FileId,
  refused: number,
  refusedAt: VaultPath,
  at: VaultPath,
): boolean {
  const { log, identity } = ledger;
  const ofDevice = (e: { readonly device: DeviceId }) => e.device === device.device;
  const moved = log.localMoves.findLast((m) => ofDevice(m) && m.toPath === at);
  if (moved === undefined || moved.fromPath !== refusedAt || moved.at >= refused) return false;
  const gone = log.deletes.find((d) => ofDevice(d) && d.path === at && d.at > moved.at);
  const vanished =
    gone !== undefined &&
    ledger.isUnobserved(gone) &&
    device.items.some((i) => i.kind === "missing" && i.file === file && i.path === at);
  const held = vanished ? gone : identity.occupant(device.device, at);
  if (held === null || held.logical === null) return false;
  const logical = identity.canonical(held.logical);
  const until = vanished ? gone.at : Number.POSITIVE_INFINITY;
  const on = [...log.moves, ...log.localMoves].some(
    (m) => ofDevice(m) && (m.fromPath === at || m.toPath === at) && m.at > moved.at && m.at < until,
  );
  if (on) return false;
  return log.acknowledgements.some((ack) => {
    if (!ofDevice(ack) || ack.outcome !== "revived" || ack.at >= moved.at) return false;
    const revision = ledger.revision(ack.revision);
    if (revision === null || revision.path !== at) return false;
    const owner = identity.linkOf(revision.file);
    return owner !== null && identity.canonical(owner) === logical;
  });
}

/**
 * FR-044, FR-049 (seed 5279): a refused file that is not at its refused path either, because the device
 * never had a local file of it there. The device wrote it where the server then held it, the server has
 * it at another path since, by this device's own acknowledged move, and at that path another file stands
 * that a refusal in force keeps there, so the device cannot place it. All from the harness's records: the
 * local bytes are a revision of the file's own line, which the server committed at the path the file
 * stands at, so nothing of the user's is held back; the file's move to the server's path was this
 * device's and committed; and the file bound at that path is reported there, refused at exactly that
 * path, and has its local file there.
 */
function standsBehindRefused(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  causes: readonly ExemptionCause[],
  cause: ExemptionCause,
  divergence: Divergence,
): boolean {
  if (divergence.kind !== "path" || divergence.file === null) return false;
  if (cause.kind !== "path-outcome" && cause.kind !== "not-representable") return false;
  if (cause.file !== divergence.file) return false;
  const server = live.find((revision) => revision.file === divergence.file);
  const local = device.files.find((f) => f.path === divergence.path);
  if (server === undefined || local === undefined) return false;
  const line = ledger.lineOf(divergence.file);
  if (!line.some((r) => r.path === divergence.path && r.state === "live")) return false;
  if (!line.some((r) => r.contentHash === local.contentHash)) return false;
  const moved = line.findLast((r) => r.path === server.path);
  const sent = moved === undefined ? null : ledger.sentOperation(moved.operationId);
  if (sent?.device !== device.device || sent.kind !== "move") return false;
  if (!device.files.some((f) => f.path === server.path)) return false;
  return causes.some(
    (other) =>
      other.kind === "path-outcome" &&
      other.file !== null &&
      other.file !== divergence.file &&
      other.path === server.path &&
      ledger.causeInForce(other) &&
      device.bindings.some((b) => b.file === other.file && b.path === server.path) &&
      device.items.some(
        (item) =>
          item.kind === "blocked" &&
          item.file === other.file &&
          item.path === server.path &&
          (item.targetPath ?? null) === null,
      ),
  );
}

/**
 * FR-049 rule 2a with decision H (seed 4896): the server has the item's file at `targetPath`, under a
 * rule of the device's own that the ledger has in force, and there, under that rule, the user put a
 * file of their own. The device neither syncs that file nor overwrites it, so the item's file stays
 * where it is. All from the harness's records: the standing rule, the user's save or move onto
 * exactly that path since it began, the file there on the device's disk, and no binding of the device
 * at that path but of a file whose own difference the user's work there explains (`workKeptUnderRule`;
 * seed 781). It explains the path difference of the item's own file, and its content difference
 * only as an occupied target does (`waitingExplains`; seed 4742): the bytes are a revision of the
 * file's own line, or the user's save of this very file on this device. It explains a file never held
 * that waits for the item's path as well (`occupiedBy`; seed 5009).
 */
function keptUnderRule(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  const target = item.targetPath ?? null;
  if (target === null || item.file === null) return false;
  if (divergence.kind !== "path" && divergence.kind !== "content") return false;
  // Another file, never held, that waits for the path the item's file keeps (seed 5009).
  if (divergence.file !== item.file) {
    if (!occupiedBy(ledger, live, device, item, divergence)) return false;
  } else if (item.path !== divergence.path) return false;
  else if (!waitingExplains(ledger, live, device, item, divergence)) return false;
  if (!live.some((revision) => revision.file === item.file && revision.path === target))
    return false;
  if (!device.files.some((f) => f.path === target)) return false;
  const there = ledger.identity.occupant(device.device, target);
  if (there === null) return false;
  const standing = ledger.log.causes.filter(
    (cause): cause is SelectiveSyncCause =>
      cause.kind === "selective-sync" &&
      cause.device === device.device &&
      pathRuleCovers(cause.pathRule, target) &&
      ledger.causeInForce(cause),
  );
  if (standing.length === 0) return false;
  const began = Math.min(...standing.map((cause) => cause.at));
  const rules = standing.map((cause) => cause.pathRule);
  // Seed 781: another file may still be bound there, when the user's work under the rule is all that
  // keeps it from where the server has it (`workKeptUnderRule`).
  const kept = (file: FileId) =>
    live.some((revision) => revision.file === file && revision.path !== target) &&
    workKeptUnderRule(live, ledger, device, { path: target, file }, began, rules);
  if (device.bindings.some((b) => b.path === target && !kept(b.file))) return false;
  const { saves, moves } = ledger.log;
  const bytes = device.files.find((f) => f.path === target)?.contentHash;
  // User-choices seed 311: the device's own copy of another file, which an applied pulled move took there
  // under the rule (decision H), keeps the path in the same way and is never removed.
  if (pulledUnder(ledger, device, { path: target }, bytes, began, rules)) return true;
  if (ledger.identity.version(there.version)?.origin !== "save") return false;
  // Seeds 589 and 630 of the user-choices profile: the save and the rule fell in one cold-start
  // reconcile, which records no event, so the device first met the file under its rule.
  const firstMet = saves.some(
    (x) =>
      x.device === device.device &&
      x.path === target &&
      x.contentHash === bytes &&
      // Seed 1320: or an earlier rule covered the path until shortly before, and the device never read
      // the path between the save and this rule.
      (ledger.inOneReconcile(x.device, x.at, began) || unreadUntil(ledger, x, began)) &&
      firstSeenUnder(ledger, x, began),
  );
  return (
    firstMet ||
    movedThereInReconcile(ledger, device, target, bytes) ||
    saves.some((x) => x.device === device.device && x.path === target && x.at > began) ||
    moves.some((x) => x.device === device.device && x.toPath === target && x.at > began)
  );
}

/**
 * The user saved this between two rules of the device that covered its path, and the device read nothing
 * at the path from the save until the later one began, at `began`.
 */
function unreadUntil(
  ledger: GhostLedger,
  save: GhostLedger["log"]["saves"][number],
  began: number,
): boolean {
  const { device, path, at } = save;
  const lifted = ledger.exclusionLiftedBefore(device, path, at);
  if (lifted === null || ledger.exclusionEndedIn(device, path, at, began)) return false;
  return !ledger.log.vaultReads.some(
    (read) =>
      read.device === device && read.path === path && read.at > lifted.ended && read.at < began,
  );
}

function blockedCauseProblem(
  state: TrueState,
  ledger: GhostLedger,
  causes: readonly ExemptionCause[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): string | null {
  const live = liveFiles(state.server);
  if (localObstacleStands(live, device, item, divergence)) return null;
  if (keptUnderRule(ledger, live, device, item, divergence)) return null;
  const occupies = (cause: ExemptionCause) =>
    occupiesTarget(ledger, live, device, item, divergence, cause, state.server.currentEpoch);
  const named = causes.filter(
    (cause) =>
      ((cause.kind === "path-outcome" ||
        cause.kind === "not-representable" ||
        cause.kind === "local-obstacle" ||
        cause.kind === "content-verification-failure") &&
        (causeNames(cause, item) || occupies(cause))) ||
      // A held file at the waited path (seed 2289): only as the occupant, never by name.
      (cause.kind === "held-local" && occupies(cause)),
  );
  if (named.length === 0) {
    return "the ledger records no path outcome, not-representable outcome, local obstacle or verification failure for it";
  }
  const standing = named.filter((cause) => ledger.causeInForce(cause));
  if (standing.length === 0) return "its recorded cause has ended";
  const placed = standing.filter(
    (cause) =>
      refusedFileStandsAway(ledger, device, cause, divergence) ||
      standsBehindRefused(ledger, live, device, causes, cause, divergence),
  );
  if (placed.length === 0) {
    return "the file is bound away from its refused path and no later move of it was answered move-stale";
  }
  const local = device.files.find((f) => f.path === item.path);
  const occupied = occupiedBy(ledger, live, device, item, divergence);
  if (
    placed.some(
      (cause) =>
        occupies(cause) ||
        causeExplains(cause, divergence, local, occupied) ||
        refusedFileDiverged(ledger, live, device, cause, divergence),
    )
  ) {
    return null;
  }
  return placed.every((cause) => "contentHash" in cause && cause.contentHash === null)
    ? `a refused path explains only a path difference, not ${divergence.kind}`
    : "the local file no longer holds the content the server refused";
}

function heldCauseProblem(
  state: TrueState,
  ledger: GhostLedger,
  causes: readonly ExemptionCause[],
  device: TrueDevice,
  item: ReportedItem,
): string | null {
  const named = causes.filter(
    (cause) =>
      cause.kind === "held-local" &&
      cause.path === item.path &&
      cause.contentHash === item.contentHash,
  );
  if (named.length === 0) return "the ledger records no held-local outcome for that content";
  const standing = named.filter((cause) => ledger.causeInForce(cause));
  if (standing.length === 0) return "its held-local outcome has ended";
  const current = standing.some(
    (cause) => cause.kind === "held-local" && cause.epoch === state.server.currentEpoch,
  );
  if (!current) return "its held-local outcome was decided under an earlier epoch";
  const local = device.files.find((f) => f.path === item.path);
  return local?.contentHash === item.contentHash
    ? null
    : "the local file does not hold the held content";
}

/**
 * A missing item is also explained by a user delete or move of its file away from its path that the
 * device never took in, while the file is not back there (owner decision of 2026-11-22). The ledger
 * judges that from its own records (`GhostLedger.unobservedRemovalExplains`).
 */
function unobservedRemoval(ledger: GhostLedger, device: TrueDevice, item: ReportedItem): boolean {
  return (
    item.file !== null && ledger.unobservedRemovalExplains(device.device, item.file, item.path)
  );
}

/**
 * A missing item is also explained by a user delete of its file at that path made while the
 * device's own selective-sync rule excluded the path: the device records no delete for it (FR-045,
 * owner decision AC of 2026-11-23), so the file stays live on the server and is missing on the
 * device. The ledger judges that from its own records (`GhostLedger.removedUnderRuleExplains`).
 */
function removedUnderRule(ledger: GhostLedger, device: TrueDevice, item: ReportedItem): boolean {
  return item.file !== null && ledger.removedUnderRuleExplains(device.device, item.file, item.path);
}

/**
 * A missing item is also explained by the absence the device recorded for the create that put it:
 * the acknowledgement of a create held recorded absent binds the new server file, or its conflict
 * copy, with no local file (owner decisions F, X and AH). The ledger judges that from its own
 * records (`GhostLedger.absentCreateExplains`).
 */
function absentCreateBound(ledger: GhostLedger, device: TrueDevice, item: ReportedItem): boolean {
  return item.file !== null && ledger.absentCreateExplains(device.device, item.file);
}

/**
 * A missing item is also explained by a user move of its file away from its path during a cold-start
 * reconcile that then wrote a server file at the move's target: the device drops that rename on
 * purpose (owner decisions J and AK). The ledger judges that from its own records
 * (`GhostLedger.movedInReconcileExplains`).
 */
function movedInReconcile(ledger: GhostLedger, device: TrueDevice, item: ReportedItem): boolean {
  return item.file !== null && ledger.movedInReconcileExplains(device.device, item.file, item.path);
}

/**
 * A missing item is also explained by a user delete of its file at that path made inside a cold-start
 * reconcile, when the device adopted the file it found there as the copy its own offer became (owner
 * decision BN). The ledger judges that from its own records
 * (`GhostLedger.deletedUnderOfferedCopyExplains`).
 */
function deletedUnderOfferedCopy(ledger: GhostLedger, device: TrueDevice, item: ReportedItem) {
  return (
    item.file !== null &&
    ledger.deletedUnderOfferedCopyExplains(device.device, item.file, item.path)
  );
}

/**
 * The harness names a disappearance by the ledger's own file at the path, and the ledger keeps an
 * adopted conflict copy under the original's logical file (FR-030). So the copy's missing item at
 * exactly the path the harness emptied is that disappearance's when this device had adopted that copy
 * before then and the copy's server line had been at the path (seed 1119).
 */
function disappearedAsCopy(
  ledger: GhostLedger,
  cause: ExemptionCause,
  item: ReportedItem,
): boolean {
  if (cause.kind !== "scripted-disappearance" || item.file === null) return false;
  if (cause.path !== item.path) return false;
  const copy = item.file;
  const { identity } = ledger;
  const original = identity.linkOf(cause.file);
  return (
    original !== null &&
    identity.isConflictCopyFile(copy) &&
    identity.adoptedCopy(cause.device, original, copy, cause.at) &&
    ledger.lineOf(copy).some((r) => r.path === cause.path && r.commitAt < cause.at)
  );
}

function missingCauseProblem(
  ledger: GhostLedger,
  causes: readonly ExemptionCause[],
  item: ReportedItem,
): string | null {
  const named = causes.filter(
    (cause) =>
      (cause.kind === "delete-held" || cause.kind === "scripted-disappearance") &&
      (cause.file === item.file || disappearedAsCopy(ledger, cause, item)),
  );
  if (named.length === 0) {
    return "the ledger records no delete-held outcome or scripted disappearance for it";
  }
  return named.some((cause) => ledger.causeInForce(cause))
    ? null
    : "its hold is resolved or the file was downloaded again";
}

function capabilityCauseProblem(
  ledger: GhostLedger,
  causes: readonly ExemptionCause[],
  item: ReportedItem,
): string | null {
  const named = causes.filter(
    (cause) =>
      cause.kind === "device-capability" && cause.itemKind === item.kind && causeNames(cause, item),
  );
  if (named.length === 0) return `the ledger records no scripted capability for this ${item.kind}`;
  return named.some((cause) => ledger.causeInForce(cause)) ? null : "that capability has ended";
}

/**
 * A placeholder is exempt only while the file's current server revision is one the device's file
 * limit recorded as too large, so a device that kept a placeholder after the file became small
 * again, or after its limit was raised, has not converged (G9).
 */
function placeholderCauseProblem(
  state: TrueState,
  ledger: GhostLedger,
  causes: readonly ExemptionCause[],
  item: ReportedItem,
): string | null {
  const named = causes.filter(
    (cause): cause is FileLimitCause => cause.kind === "file-limit" && causeNames(cause, item),
  );
  if (named.length === 0) return "the ledger records no file limit for this placeholder";
  const standing = named.filter((cause) => ledger.causeInForce(cause));
  if (standing.length === 0) return "that file limit has ended";
  const current = latestRevisions(state.server);
  // Every difference a placeholder may explain has a live server file, so naming it is enough.
  const describes = standing.some(
    (cause) => current.get(cause.file)?.revisionId === cause.revisionId,
  );
  return describes
    ? null
    : "the file's current revision is not the one its file limit recorded as too large";
}

function excludedCauseProblem(
  ledger: GhostLedger,
  causes: readonly ExemptionCause[],
  item: ReportedItem,
  divergence: Divergence,
  movedIn = false,
  refusedOutsideRule = false,
): string | null {
  const covering = (path: VaultPath) =>
    causes.filter(
      (cause) => cause.kind === "selective-sync" && pathRuleCovers(cause.pathRule, path),
    );
  // Each path may be covered by a rule of its own (rule 5; user-choices seeds 213 and 971).
  const held = movedIn || refusedOutsideRule;
  const named = [covering(item.path), ...(held ? [] : [covering(divergence.path)])];
  if (named.some((rules) => rules.length === 0))
    return "the ledger records no selective-sync rule covering this path";
  return named.every((rules) => rules.some((cause) => ledger.causeInForce(cause)))
    ? null
    : "that rule has ended";
}

/**
 * A file another device moved into a folder this device excludes (owner decision H of 2026-11-22,
 * FR-049, machine-interface 5.5 rule 5). A device holding the file moves it there and ends its
 * binding, so the file is unbound at the server's path and the `excluded` item there explains it by
 * path alone. Only a missing file stays behind: the device keeps its binding and missing item at
 * the old path (FR-119) and records the exclusion at the server's path. Such an `excluded` item,
 * naming the very file at the path the server has it, explains that file's `path` difference at its
 * old path while the device holds no local file there and reports the file missing at that path.
 * A file still bound at its old path with a local file there is not explained, unless that local file
 * is another server file's (`anotherServerFileAt`; seed 9): decision H moves it,
 * and a file kept there by an occupied target is reported by its rule 2a blocked item instead.
 */
function movedIntoExclusion(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  if (item.kind !== "excluded") return false;
  if (item.file === null || item.file !== divergence.file) return false;
  const live = liveFiles(state.server);
  const local = device.files.find((f) => f.path === divergence.path);
  // With another server's file there, its content is not the missing file's either (seed 800).
  if (divergence.kind === "content") {
    if (local === undefined) return false;
  } else if (divergence.kind !== "path") return false;
  if (local !== undefined && !anotherServerFileAt(ledger, live, device, divergence, local))
    return false;
  const missing = device.items.some(
    (m) => m.kind === "missing" && m.file === item.file && m.path === divergence.path,
  );
  if (!missing) return false;
  return live.some((revision) => revision.file === item.file && revision.path === item.path);
}

/**
 * FR-049 rule 5 with FR-044 (user-choices seed 82): the server has the file at a path under a standing
 * rule of the device, and the user had moved it out of there, to where the server refused the device's
 * own move of it, a refusal in force. The path difference is the refusal's. The content the device keeps
 * is a revision of the file's own line, and every later one with other content reached the device only
 * after the rule began: the device takes in nothing at an excluded path.
 */
function refusedOutsideExclusion(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  if (divergence.kind !== "content" || item.kind !== "excluded") return false;
  const { file } = divergence;
  if (file === null || item.file !== file) return false;
  const server = liveFiles(state.server).find((revision) => revision.file === file);
  if (server === undefined || server.path !== item.path) return false;
  const { causes, delivered } = ledger.log;
  const refused = causes.some(
    (cause) =>
      cause.kind === "path-outcome" &&
      cause.device === device.device &&
      cause.file === file &&
      cause.path === divergence.path &&
      ledger.causeInForce(cause),
  );
  const rule = causes.find(
    (cause) =>
      cause.kind === "selective-sync" &&
      cause.device === device.device &&
      pathRuleCovers(cause.pathRule, server.path) &&
      ledger.causeInForce(cause),
  );
  const local = device.files.find((f) => f.path === divergence.path);
  if (!refused || rule === undefined || local === undefined) return false;
  const line = ledger.lineOf(file);
  const held = line.findLastIndex((revision) => revision.contentHash === local.contentHash);
  if (held < 0) return false;
  const later = new Set(line.slice(held + 1).map((revision) => revision.revisionId));
  return !delivered.some(
    (d) =>
      d.device === device.device && d.at < rule.at && d.revision !== null && later.has(d.revision),
  );
}

/**
 * The local file at the missing file's path is another one (seed 9, device B): the server has a file
 * live at exactly that path with exactly these bytes, and the device binds that file there. Or the
 * server has that file elsewhere, with exactly these bytes, because it refused this device's own
 * move of it to exactly that path, and that outcome stands (FR-044; seed 819, device A).
 */
function anotherServerFileAt(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  divergence: Divergence,
  local: TrueLocalFile,
): boolean {
  return live.some(
    (revision) =>
      revision.file !== divergence.file &&
      (revision.path === divergence.path ||
        ledger.log.causes.some(
          (cause) =>
            cause.kind === "path-outcome" &&
            cause.device === device.device &&
            cause.file === revision.file &&
            cause.path === divergence.path &&
            ledger.causeInForce(cause),
        )) &&
      revision.contentHash === local.contentHash &&
      device.bindings.some((b) => b.file === revision.file && b.path === divergence.path),
  );
}

/**
 * SP-247 (orchestrator decision of 2026-11-22): a move out of the synced set that the server held
 * as a delete leaves the device's file where the user put it, bound there with a missing item for
 * the hold, as the `delete-held` row says. Such an item explains a `path` difference of its own
 * file at that path while a `delete-held` outcome for that file on this device stands.
 */
function heldDeleteKeptAt(
  ledger: GhostLedger,
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  if (divergence.kind !== "path" || item.kind !== "missing") return false;
  if (item.file === null || item.file !== divergence.file || item.path !== divergence.path) {
    return false;
  }
  return ledger.log.causes.some(
    (cause) =>
      cause.device === device.device &&
      cause.kind === "delete-held" &&
      cause.file === item.file &&
      ledger.causeInForce(cause),
  );
}

/** Null when this reported item exempts the difference, otherwise why it does not. */
function itemProblem(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): string | null {
  const causes = ledger.log.causes.filter((cause) => cause.device === device.device);
  switch (item.kind) {
    case "blocked":
      return blockedCauseProblem(state, ledger, causes, device, item, divergence);
    case "held":
      return heldCauseProblem(state, ledger, causes, device, item);
    case "missing":
      return unobservedRemoval(ledger, device, item) ||
        removedUnderRule(ledger, device, item) ||
        absentCreateBound(ledger, device, item) ||
        movedInReconcile(ledger, device, item) ||
        deletedUnderOfferedCopy(ledger, device, item)
        ? null
        : missingCauseProblem(ledger, causes, item);
    case "quarantine":
      return capabilityCauseProblem(ledger, causes, item);
    case "placeholder":
      return placeholderCauseProblem(state, ledger, causes, item);
    case "excluded":
      return excludedCauseProblem(
        ledger,
        causes,
        item,
        divergence,
        movedIntoExclusion(state, ledger, device, item, divergence),
        refusedOutsideExclusion(state, ledger, device, item, divergence),
      );
    case "kept-copy":
      return keptCopyProblem(state, ledger, device, item);
  }
}

/**
 * FR-045, owner ruling of 2026-12-01 (seeds 3676, 111): the device keeps the untouched local copy of a
 * file the server deleted and does not send it as a new file. Its record is a claim. It explains a
 * local file with no binding only while that file holds exactly the recorded content and the harness's
 * own records show the case (`GhostLedger.keptCopyExplains`): another party's delete of that file with
 * that content at that path, either pulled by this device under its own rule over the path or never
 * pulled before a reconcile it began under that rule, and nothing of the user's put there since.
 */
function keptCopyProblem(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  item: ReportedItem,
): string | null {
  if (item.file === null || item.contentHash === null) return "the record names no file or content";
  const local = device.files.find((f) => f.path === item.path);
  if (local?.contentHash !== item.contentHash)
    return "the local file does not hold the content of the deleted file";
  const explained = ledger.keptCopyExplains(
    device.device,
    item.file,
    item.path,
    item.contentHash,
    state.server.currentEpoch,
  );
  return explained
    ? null
    : "the ledger records no delete of that file that the device pulled, or reconciled after, under its rule";
}

/**
 * An `excluded` item is judged by its path alone (`excludedCauseProblem`): the selective-sync rule
 * covers paths, not files. So it is a candidate for a difference at its path even when it names
 * another file, such as a server file deleted since the device recorded the exclusion, while the
 * device keeps an edit of a bound file there that the rule rightly kept from being sent.
 */
function excludedAtPath(item: ReportedItem, divergence: Divergence): boolean {
  return item.kind === "excluded" && item.path === divergence.path;
}

/** The differences the device's own standing selective-sync rule can explain by itself. */
const SELECTIVE_SYNC_KINDS: readonly DivergenceKind[] = ["content", "path", "unbound-local"];

/**
 * True when the device's own selective-sync rule, in force in the ledger's record of that device's
 * rules, covers the path where it binds a file, and the difference there is the user's own work
 * since that rule took effect: content the user saved at that path after the rule began, or a move
 * the user made to that path after it. Nothing obliges the device to report an item for a bound
 * file whose folder became excluded, so the rule itself explains the difference while it stands,
 * judged from the kernel's record as `localObstacleStands` judges an obstacle. Once the rule ends,
 * the difference must be resolved or reported. Any other content or path is not explained.
 * A new file the user saved under the rule (`unbound-local`) is judged as content is: the device
 * rightly sends nothing for it and keeps no binding, so the ledger's save of exactly that content at
 * that path on that device after the rule began explains it (2026-11-22).
 * Content of a bound file is judged the same way for a save the device had not taken in when the
 * rule began (`firstSeenUnder`, seed 969): the device first meets it under its rule.
 */
function selectiveSyncStands(
  live: readonly TrueRevision[],
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Divergence,
): boolean {
  if (!SELECTIVE_SYNC_KINDS.includes(divergence.kind)) return false;
  const standing = ledger.log.causes.filter(
    (cause): cause is SelectiveSyncCause =>
      cause.kind === "selective-sync" &&
      cause.device === device.device &&
      pathRuleCovers(cause.pathRule, divergence.path) &&
      ledger.causeInForce(cause),
  );
  const since = standing.map((cause) => cause.at);
  if (since.length === 0) return false;
  const rules = standing.map((cause) => cause.pathRule);
  const began = Math.min(...since);
  if (divergence.kind === "path") {
    return (
      ledger.log.moves.some(
        (move) =>
          move.device === device.device && move.toPath === divergence.path && move.at > began,
      ) || workKeptUnderRule(live, ledger, device, divergence, began, rules)
    );
  }
  const local = device.files.find((f) => f.path === divergence.path)?.contentHash;
  if (
    divergence.kind === "unbound-local" &&
    (movedOutUnder(ledger, device, divergence, local, began) ||
      pulledUnder(ledger, device, divergence, local, began, rules))
  ) {
    return true;
  }
  if (
    divergence.kind === "unbound-local" &&
    movedOnFirstSeenUnder(ledger, device, divergence.path, local, began)
  ) {
    return true;
  }
  if (
    divergence.kind === "unbound-local" &&
    (movedThereInReconcile(ledger, device, divergence.path, local) ||
      unboundByReconcileUnderRule(ledger, device, divergence.path, local))
  ) {
    return true;
  }
  if (
    divergence.kind === "content" &&
    carriedHereUnderStandingRule(ledger, device, divergence.path, local)
  ) {
    return true;
  }
  return ledger.log.saves.some(
    (save) =>
      save.device === device.device &&
      save.path === divergence.path &&
      save.contentHash === local &&
      (save.at > began ||
        ((divergence.kind === "unbound-local" || divergence.kind === "content") &&
          firstSeenUnder(ledger, save, began))),
  );
}

/**
 * Decision M, for the path of a bound file (seeds 522, 776, 781): the server holds the file at another
 * path that this device's standing rules cover as well, as when its create became a conflict copy, and
 * the device keeps it where the user's own work under the rule stands. It moves nothing there: the
 * bytes are not the ones it knows for the file. All from the harness's records: a standing rule covers
 * the server's path; the local bytes are a save the user made at this path on this device since the
 * rule began, or one the device had not taken in by then; and no move of the user's that the device
 * took in brought this file to the path before the rule, which the server would be owed (another
 * file's move there, as of one answered with a conflict copy, owes it nothing; seed 89). Once the rule
 * ends the difference must be resolved or reported.
 */
function workKeptUnderRule(
  live: readonly TrueRevision[],
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Pick<Divergence, "path" | "file">,
  began: number,
  rules: readonly SelectiveSyncCause["pathRule"][],
): boolean {
  const server = live.find((revision) => revision.file === divergence.file);
  if (server === undefined || !rules.some((rule) => pathRuleCovers(rule, server.path)))
    return false;
  const local = device.files.find((f) => f.path === divergence.path)?.contentHash;
  if (local === undefined) return false;
  const own = ledger.identity.linkOf(server.file);
  const moved = ledger.log.moves.some(
    (move) =>
      move.device === device.device &&
      move.toPath === divergence.path &&
      move.logical !== null &&
      own !== null &&
      ledger.identity.canonical(move.logical) === ledger.identity.canonical(own) &&
      !ledger.isUnobserved(move),
  );
  if (own === null || moved) return false;
  return ledger.log.saves.some(
    (save) =>
      save.device === device.device &&
      save.path === divergence.path &&
      save.contentHash === local &&
      (save.at > began || firstSeenUnder(ledger, save, began)),
  );
}

/**
 * True when the device had not taken this save in when the rule began: no queue item of its
 * version reached the device's store before then (seeds 165, 196). The device may have been down
 * at the save, or busy with a long job until a crash discarded the event (FR-136), or simply not
 * yet have recorded the event. Whenever it decides the file, the rule is in force and the file is
 * a new local file inside a folder it excludes, so it rightly sends nothing, as for a file saved
 * there after the rule began.
 */
function firstSeenUnder(
  ledger: GhostLedger,
  save: GhostLedger["log"]["saves"][number],
  began: number,
): boolean {
  const root = ledger.identity.dutyRoot(save.version);
  return !ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === save.device &&
      edit.at < began &&
      edit.version !== null &&
      ledger.identity.dutyRoot(edit.version.version) === root,
  );
}

/**
 * The same for a new file the user moved on from where it was saved, before the device recorded
 * anything of it (seed 5658 at 140 actions, device A: both were made while the device was down, and
 * the rule began before it started). This device's user saved exactly this content, the device had
 * not taken that save in when the rule began (`firstSeenUnder`), the server has no file of it, and
 * the user's own moves of that file on this device since lead from the save's path to exactly this
 * path. A file the device had recorded, a server file's local file and a file that ended elsewhere
 * are not explained.
 */
function movedOnFirstSeenUnder(
  ledger: GhostLedger,
  device: TrueDevice,
  path: VaultPath,
  local: ContentHash | undefined,
  began: number,
): boolean {
  if (local === undefined) return false;
  const { identity } = ledger;
  return ledger.log.saves.some((save) => {
    if (save.device !== device.device || save.contentHash !== local) return false;
    if (identity.fileOf(save.logical) !== null || !firstSeenUnder(ledger, save, began))
      return false;
    let at = save.path;
    for (const move of ledger.log.moves) {
      if (move.device !== save.device || move.at < save.at || move.fromPath !== at) continue;
      if (move.logical === null) continue;
      if (identity.canonical(move.logical) === identity.canonical(save.logical)) at = move.toPath;
    }
    return at !== save.path && at === path;
  });
}

/**
 * Owner decision H (2026-11-22): the device itself moved its local file into a folder its own rule
 * excludes, applying another device's move, and the file then left the synced set there. The local
 * copy is never removed, so it may stay unbound in that folder, as when a later entry takes the
 * server's file back out and the device fetches it at the new path. The ledger's local move by this
 * device, after the rule began, from a path the rule does not cover to exactly this path, with
 * exactly this content arriving, explains the file while the rule stands. A later edit of the copy
 * is the user's own save there, which the caller judges.
 */
function pulledUnder(
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Pick<Divergence, "path">,
  local: ContentHash | undefined,
  began: number,
  rules: readonly SelectiveSyncCause["pathRule"][],
): boolean {
  if (local === undefined) return false;
  return ledger.log.localMoves.some(
    (move) =>
      move.device === device.device &&
      move.toPath === divergence.path &&
      move.contentHash === local &&
      move.at > began &&
      !rules.some((rule) => pathRuleCovers(rule, move.originalPath ?? move.fromPath)),
  );
}

/**
 * SP-115, FR-045: the user moved a file on this device into a folder its own rule excludes, after
 * the rule began. The device sends the move out of the synced set as a delete and keeps the local
 * file, unbound, where the user put it. The ledger's move to exactly this path, out of the synced
 * set, with exactly this content arriving there, explains the file while the rule stands.
 */
function movedOutUnder(
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Divergence,
  local: ContentHash | undefined,
  began: number,
): boolean {
  return ledger.log.moves.some(
    (move) =>
      move.device === device.device &&
      move.toPath === divergence.path &&
      move.leavesSyncedSet &&
      move.localHash === local &&
      local !== undefined &&
      move.at > began,
  );
}

/**
 * Seed 50, FR-044 and owner decisions B2 and AM: the bytes at `local` are a save of the refused
 * file `file`, which the device keeps bound there and holds back while the refusal stands. All of
 * it is read from the harness's own records: the device reports that file's own blocked item at
 * exactly that path; the ledger holds a path outcome or `not-representable` outcome for that file
 * on that device at that path, still in force; and the bytes are a version the user saved at that
 * path on that device, of that file's own logical file, after the refusal, or after the device
 * recorded the refused move and before the refusal (decision BA, `savedWhileMoveRecorded`). Bytes
 * no user saved there, another device's or another logical file's save, a save from before the
 * move, an item at another path and a refusal since ended give the bytes to no one.
 */
function refusedFilesHeldBackSave(
  ledger: GhostLedger,
  device: TrueDevice,
  file: FileId,
  local: TrueLocalFile,
): boolean {
  const reported = device.items.some(
    (item) =>
      item.kind === "blocked" &&
      item.file === file &&
      item.path === local.path &&
      (item.targetPath ?? null) === null,
  );
  const logical = ledger.identity.linkOf(file);
  if (!reported || logical === null) return false;
  const own = ledger.identity.canonical(logical);
  return ledger.log.causes.some(
    (cause) =>
      cause.device === device.device &&
      (cause.kind === "path-outcome" || cause.kind === "not-representable") &&
      cause.file === file &&
      cause.path === local.path &&
      ledger.causeInForce(cause) &&
      (savedWhileMoveRecorded(ledger, device, file, cause.at, local) ||
        ledger
          .versions(device.device)
          .some(
            (save) =>
              save.at > cause.at &&
              save.path === local.path &&
              save.contentHash === local.contentHash &&
              ledger.identity.canonical(save.logical) === own,
          )),
  );
}

/**
 * A file the device reports missing, for a cause INV-1 accepts (an unobserved user delete or move,
 * a vanished create, a held delete), is not at its bound path, so the bytes there are not its
 * content when the kernel's record gives them to another file the device binds at that same path,
 * live on the server, whose base they are (seed 360: a pull wrote that file where the vanished
 * create's binding stands). The missing item explains the content difference. Bytes no other
 * binding at the path accounts for, or a missing item with no accepted cause, are still reported.
 * The other file's bytes may instead be a save of it that its standing refusal holds back
 * (`refusedFilesHeldBackSave`, seed 50), or another file the user moved out of the synced set onto
 * the path under the device's standing rule (`anotherMovedOutHere`).
 */
function missingUnderAnotherFile(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Divergence,
): boolean {
  if (divergence.kind !== "content" || divergence.file === null) return false;
  const local = device.files.find((f) => f.path === divergence.path);
  if (local === undefined) return false;
  const live = liveFiles(state.server);
  const another = device.bindings.some(
    (b) =>
      b.file !== divergence.file &&
      b.path === divergence.path &&
      (b.baseHash === local.contentHash ||
        refusedFilesHeldBackSave(ledger, device, b.file, local)) &&
      live.some((revision) => revision.file === b.file),
  );
  if (!another && !anotherMovedOutHere(ledger, device, divergence, local.contentHash)) return false;
  return device.items.some(
    (item) =>
      item.kind === "missing" &&
      item.file === divergence.file &&
      item.path === divergence.path &&
      itemProblem(state, ledger, device, item, divergence) === null,
  );
}

/**
 * FR-045, SP-115 with FR-119 (user-choices seeds 411, 665 and 870): a standing rule of the device covers the
 * missing file's path, and since it began the user moved another file out of the synced set onto
 * exactly that path with exactly these bytes. The device sends that move as a delete of the other file
 * and keeps its local file there unbound, so the bytes are no content of the missing one. The same when
 * the move, out of the synced set by the rules of its time, and the standing rule's beginning fell in one
 * cold-start reconcile, which records no event (user-choices seed 3).
 */
function anotherMovedOutHere(
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Divergence,
  local: ContentHash,
  inReconcile = false,
): boolean {
  const own = divergence.file === null ? null : ledger.identity.linkOf(divergence.file);
  const standing = ledger.log.causes.filter(
    (cause) =>
      cause.kind === "selective-sync" &&
      cause.device === device.device &&
      pathRuleCovers(cause.pathRule, divergence.path) &&
      ledger.causeInForce(cause),
  );
  if (own === null || standing.length === 0) return false;
  const began = Math.min(...standing.map((cause) => cause.at));
  return ledger.log.moves.some(
    (move) =>
      move.device === device.device &&
      move.toPath === divergence.path &&
      move.leavesSyncedSet &&
      move.localHash === local &&
      ((move.at > began && !inReconcile) ||
        ledger.reconcileOpenThrough(move.device, move.at, began)) &&
      move.logical !== null &&
      ledger.identity.canonical(move.logical) !== ledger.identity.canonical(own),
  );
}

/**
 * The same with no missing item (user-choices seed 411): that move fell in one cold-start reconcile with the
 * standing rule's beginning, the device had bound the missing file there before in that reconcile, and the
 * user's file stood at the path when it looked: it says nothing of a file it finds at a path it excludes.
 */
function movedOverInReconcile(
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Divergence,
): boolean {
  if (divergence.kind !== "content" || divergence.path === null) return false;
  const local = device.files.find((f) => f.path === divergence.path);
  if (local === undefined) return false;
  if (!device.bindings.some((b) => b.file === divergence.file && b.path === local.path))
    return false;
  return anotherMovedOutHere(ledger, device, divergence, local.contentHash, true);
}

/**
 * Machine-interface rule 2a: a file the device has never held gets no item of its own while a local
 * file the device keeps occupies the path the server gives it; the occupying file's item stands for
 * it. A held item (FR-074) at exactly that path is such an occupier: the device keeps the held file
 * and must neither send nor replace it, so the never-held file waits (`waitsForPath`). The held item
 * is then judged as for its own file (`heldCauseProblem`): a held-local outcome for that content at
 * that path, in the current epoch, with the local file still holding it (seed 276).
 */
function heldOccupies(
  ledger: GhostLedger,
  live: readonly TrueRevision[],
  device: TrueDevice,
  item: ReportedItem,
  divergence: Divergence,
): boolean {
  return (
    item.kind === "held" &&
    item.path === divergence.path &&
    item.file !== divergence.file &&
    divergence.kind === "content" &&
    waitsForPath(ledger, live, device, divergence)
  );
}

/** Null when the difference is exempt, otherwise why it is not. */
function exemptionProblem(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  divergence: Divergence,
): string | null {
  const live = liveFiles(state.server);
  if (selectiveSyncStands(live, ledger, device, divergence)) return null;
  if (missingUnderAnotherFile(state, ledger, device, divergence)) return null;
  if (movedOverInReconcile(ledger, device, divergence)) return null;
  const candidates = device.items.filter(
    (item) =>
      ITEM_KINDS_FOR[divergence.kind].includes(item.kind) &&
      (item.file !== null && divergence.file !== null
        ? item.file === divergence.file ||
          occupiedBy(ledger, live, device, item, divergence) ||
          excludedAtPath(item, divergence)
        : item.path === divergence.path),
  );
  candidates.push(
    ...device.items.filter((item) => heldDeleteKeptAt(ledger, device, item, divergence)),
  );
  candidates.push(
    ...device.items.filter((item) => heldOccupies(ledger, live, device, item, divergence)),
  );
  if (candidates.length === 0) return "the device reports no item that could explain it";
  const problems: string[] = [];
  for (const item of candidates) {
    const problem = itemProblem(state, ledger, device, item, divergence);
    if (problem === null) return null;
    problems.push(`${item.kind}: ${problem}`);
  }
  return problems.join("; ");
}

function plainChangeProduces(
  change: TruePlainChange,
  path: VaultPath,
  live: TrueRevision | undefined,
): boolean {
  if (change.state !== "pending") return false;
  if (live === undefined) return change.fromPath === path && change.action !== "write";
  return (
    change.action !== "remove" && change.toPath === path && change.contentHash === live.contentHash
  );
}

function scriptedFailureApplies(
  state: TrueState,
  ledger: GhostLedger,
  path: VaultPath,
  live: TrueRevision | undefined,
): boolean {
  return ledger.log.plainFailures.some(
    (failure) =>
      failure.path === path &&
      state.server.plainChanges.some(
        (change) => change.seq === failure.seq && plainChangeProduces(change, path, live),
      ),
  );
}

function diskMatches(state: TrueState, path: VaultPath, cause: DiskMutation): boolean {
  const plain = state.server.plainFiles.find((f) => f.path === path);
  switch (cause.disk.kind) {
    case "absent":
      return plain === undefined;
    case "unreadable":
      return plain?.kind === "unreadable";
    case "file":
      return plain?.kind === "file" && plain.contentHash === cause.disk.contentHash;
  }
}

function findingMatchesCause(diskFinding: TrueDiskFinding, cause: DiskMutation): boolean {
  switch (cause.disk.kind) {
    case "absent":
      return diskFinding.category === "missing" && diskFinding.contentHash === null;
    case "unreadable":
      return (
        (diskFinding.category === "unreadable" || diskFinding.category === "symlink") &&
        diskFinding.contentHash === null
      );
    case "file":
      return diskFinding.contentHash === cause.disk.contentHash;
  }
}

/** Null when an open disk finding exempts the path, otherwise why it does not. */
function diskFindingProblem(state: TrueState, ledger: GhostLedger, path: VaultPath): string | null {
  const open = state.server.diskFindings.filter(
    (f) => f.path === path && (f.state === "held" || f.state === "flagged"),
  );
  if (open.length === 0) return "no held or flagged disk finding covers it";
  const causes = ledger.log.diskMutations.filter((mutation) => mutation.path === path);
  const cause = causes[causes.length - 1];
  if (cause === undefined) return "the ledger records no disk change that caused the finding";
  const matching = open.filter((f) => findingMatchesCause(f, cause));
  if (matching.length === 0)
    return "the finding does not match the disk change the ledger recorded";
  if (!diskMatches(state, path, cause)) return "the disk no longer holds what the ledger recorded";
  if (matching.every((f) => f.category === "missing")) {
    const later = ledger.log.commits.some(
      (commit) => commit.at > cause.at && commit.plainChangePaths.includes(path),
    );
    if (later) return "a later commit added a plain-file change for this missing path";
  }
  return null;
}

function plainDescription(state: TrueState, path: VaultPath): string {
  const plain = state.server.plainFiles.find((f) => f.path === path);
  if (plain === undefined) return "nothing";
  return plain.kind === "unreadable" ? "unreadable bytes" : plain.contentHash;
}

function checkPlainFiles(state: TrueState, ledger: GhostLedger): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const live = liveFiles(state.server);
  const paths = new Set<VaultPath>([
    ...live.map((revision) => revision.path),
    ...state.server.plainFiles.map((file) => file.path),
  ]);
  for (const path of paths) {
    const server = live.find((revision) => revision.path === path);
    const plain = state.server.plainFiles.find((f) => f.path === path);
    const same =
      server !== undefined && plain?.kind === "file" && plain.contentHash === server.contentHash;
    if (same) continue;
    if (scriptedFailureApplies(state, ledger, path, server)) continue;
    const problem = diskFindingProblem(state, ledger, path);
    if (problem === null) continue;
    const expected = server?.contentHash ?? "no file";
    out.push(
      finding(
        "INV-1",
        "plain-file",
        `the server disk holds ${plainDescription(state, path)} at ${path} but the journal has ${expected}, and it is not exempt: ${problem}`,
      ),
    );
  }
  return out;
}

/** INV-1, asserted at quiescence. */
export function checkInv1(state: TrueState, ledger: GhostLedger): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  for (const device of state.devices) {
    for (const divergence of deviceDivergences(state, device)) {
      const problem = exemptionProblem(state, ledger, device, divergence);
      if (problem === null) continue;
      out.push(
        finding(
          "INV-1",
          `device:${divergence.kind}`,
          `device ${device.device}: ${divergence.detail}, and it is not exempt: ${problem}`,
        ),
      );
    }
  }
  out.push(...checkPlainFiles(state, ledger));
  return out;
}

/**
 * The first reconcile a device finished after a rollback that could have seen it (seed 187). A
 * reconcile the harness recorded as open when the rollback happened, and not begun again since,
 * read the server before the rollback and so had no chance to offer what the rollback took: its
 * finish is not the device's chance. A finish with no recorded opening before it counts, as does
 * one whose reconcile opened or began again after the rollback, and one that follows a reconcile
 * already finished before the rollback.
 */
function finishedAfterRollback(
  ledger: GhostLedger,
  device: DeviceId,
  rollback: RollbackRecord,
): { readonly at: number } | undefined {
  const { reconcileStarts, reconcileRestarts, reconcileFinishes } = ledger.log;
  return reconcileFinishes.find((finish) => {
    if (finish.device !== device || finish.at <= rollback.at) return false;
    const opened = [...reconcileStarts, ...reconcileRestarts]
      .filter((e) => e.device === device && e.at < finish.at)
      .reduce((latest, e) => Math.max(latest, e.at), Number.NEGATIVE_INFINITY);
    if (opened === Number.NEGATIVE_INFINITY || opened > rollback.at) return true;
    return reconcileFinishes.some(
      (e) => e.device === device && e.at > opened && e.at < rollback.at,
    );
  });
}

/**
 * Whether the user replaced or deleted, on the holder's device and inside the window, the local
 * file that held the content. The file is looked for where the user's own moves in the window took
 * it (seeds 2197, 1707 and 647): a move from the path the file is at, recorded by the harness when
 * the user made it. A save of the same bytes, and a save or delete at a path the file had left
 * or had not reached yet, replaces nothing.
 */
function heldFileReplaced(
  ledger: GhostLedger,
  holder: RollbackHolder,
  hash: ContentHash,
  inWindow: (at: number) => boolean,
): boolean {
  const { saves, moves, deletes } = ledger.log;
  const mine = (e: { readonly device: DeviceId | null; readonly at: number }): boolean =>
    e.device === holder.device && inWindow(e.at);
  const acts = [
    ...saves.filter(mine).map((s) => ({ at: s.at, path: s.path, to: null, hash: s.contentHash })),
    ...deletes.filter(mine).map((d) => ({ at: d.at, path: d.path, to: null, hash: null })),
    ...moves.filter(mine).map((m) => ({ at: m.at, path: m.fromPath, to: m.toPath, hash: null })),
  ].sort((a, b) => a.at - b.at);
  let path = holder.path;
  for (const act of acts) {
    if (act.path !== path) continue;
    if (act.to !== null) path = act.to;
    else if (act.hash !== hash) return true;
  }
  return false;
}

function holderRemains(
  ledger: GhostLedger,
  holder: RollbackHolder,
  hash: ContentHash,
  rollback: RollbackRecord,
): boolean {
  const offered = ledger.log.sent.some(
    (op) =>
      op.device === holder.device &&
      op.kind === "reconcile-offer" &&
      op.contentHash === hash &&
      op.at > rollback.at &&
      !offerDropped(ledger, op, holder, hash),
  );
  if (offered) return true;
  // A device that finished its reconcile without offering the content cannot be released later.
  const finished = finishedAfterRollback(ledger, holder.device, rollback);
  const cutoff = finished?.at ?? Number.POSITIVE_INFINITY;
  const inWindow = (at: number): boolean => at > rollback.at && at < cutoff;
  const localGone = holder.path === null || heldFileReplaced(ledger, holder, hash, inWindow);
  const queueGone =
    !holder.inQueue ||
    ledger.log.storesDestroyed.some((e) => e.device === holder.device && inWindow(e.at)) ||
    answeredFromBefore(ledger, holder, hash, rollback, inWindow);
  return !(localGone && queueGone);
}

/**
 * An offer of content a rollback removed that does not bind its holder for ever: an older version the
 * user has since saved over may be lost to a rollback, as to a crash. Either a later rollback took the
 * revision the offer committed, and was told of, and recorded the holders anew (seed 5377); or no
 * commit and no acknowledging result answered it and the reconcile that held it began again, which
 * drops an offer (decision R: a reconcile offer is not a durable queue item), with no read of the
 * content since (seed 5387). An offer whose commit stands, or is gone with no rollback, one nothing
 * answered in a reconcile that went on, and one read again after that still bind the holder.
 */
function offerDropped(
  ledger: GhostLedger,
  offer: { readonly operationId: Acknowledgement["operationId"]; readonly at: number },
  holder: RollbackHolder,
  hash: ContentHash,
): boolean {
  const taken = (id: RevisionId): boolean =>
    ledger.log.rollbacks.some(
      (later) => later.at > offer.at && later.removedRevisions.includes(id),
    );
  const named = [
    ...ledger.log.commits
      .filter((commit) => commit.operationId === offer.operationId && commit.at > offer.at)
      .flatMap((commit) => commit.revisions.filter((revision) => revision.contentHash === hash))
      .map((revision) => revision.revisionId),
    ...ledger.log.acknowledgements
      .filter(
        (ack) =>
          ack.operationId === offer.operationId && ack.at > offer.at && isValidAcknowledgement(ack),
      )
      .map((ack) => ack.revision),
  ];
  if (named.length > 0) return named.every(taken);
  const restart = ledger.log.reconcileRestarts.find(
    (event) => event.device === holder.device && event.at > offer.at,
  );
  return (
    restart !== undefined &&
    !ledger.log.vaultReads.some(
      (read) => read.device === holder.device && read.at > restart.at && read.contentHash === hash,
    )
  );
}

/**
 * The queue item that held the content was answered by a result the server had made before the
 * rollback took the revision it names (seed 3737): the result was on its way when the server came
 * back from the older store, the device could not tell, and it ended the item, as any valid result
 * ends one. The content then stands only in the local file, if anywhere.
 */
function answeredFromBefore(
  ledger: GhostLedger,
  holder: RollbackHolder,
  hash: ContentHash,
  rollback: RollbackRecord,
  inWindow: (at: number) => boolean,
): boolean {
  return ledger.log.acknowledgements.some(
    (ack) =>
      ack.device === holder.device &&
      inWindow(ack.at) &&
      isValidAcknowledgement(ack) &&
      ack.queuedHash === hash &&
      rollback.removedRevisions.includes(ack.revision),
  );
}

function acknowledgedHashes(ledger: GhostLedger): Map<ContentHash, number> {
  const latest = new Map<ContentHash, number>();
  for (const ack of ledger.log.acknowledgements) {
    if (!isAcknowledgingOutcome(ack.outcome)) continue;
    // A result that arrived after a rollback took the revision it names acknowledges nothing the
    // server still holds: that rollback applies to the hash as if the result had come before it.
    if (
      ledger.log.rollbacks.some((r) => r.at < ack.at && r.removedRevisions.includes(ack.revision))
    )
      continue;
    latest.set(ack.queuedHash, ack.at);
    if (ack.deviceVersionHash !== null) latest.set(ack.deviceVersionHash, ack.at);
  }
  return latest;
}

/**
 * FR-045, FR-066 (user-choices seed 347): the holder holds the content in its local file alone, where it lay
 * at the rollback, and a selective-sync rule of the holder in force covers that path. The device offers
 * nothing from a folder its user excluded: the content is owed once the rule ends.
 */
function keptOutByRule(
  state: TrueState,
  ledger: GhostLedger,
  holder: RollbackHolder,
  hash: ContentHash,
): boolean {
  const { path } = holder;
  if (path === null || holder.inQueue) return false;
  const device = state.devices.find((d) => d.device === holder.device);
  if (device?.files.find((f) => f.path === path)?.contentHash !== hash) return false;
  return ledger.log.causes.some(
    (cause) =>
      cause.kind === "selective-sync" &&
      cause.device === holder.device &&
      pathRuleCovers(cause.pathRule, path) &&
      ledger.causeInForce(cause),
  );
}

/** Whether a hash removed by a rollback must be reachable now, and which holder obliges that. */
function rollbackObligation(
  state: TrueState,
  ledger: GhostLedger,
  hash: ContentHash,
  rollbacks: readonly RollbackRecord[],
): DeviceId | null {
  for (const rollback of rollbacks) {
    const removed = rollback.removedHashes.find((r) => r.contentHash === hash);
    if (removed === undefined) continue;
    for (const holder of removed.holders) {
      if (!holderRemains(ledger, holder, hash, rollback)) continue;
      if (keptOutByRule(state, ledger, holder, hash)) continue;
      const reconciled = finishedAfterRollback(ledger, holder.device, rollback) !== undefined;
      if (state.quiescent || reconciled) return holder.device;
    }
  }
  return null;
}

/**
 * The files that can restore content a rollback removed: the files it was taken from, the copies
 * recorded of them, and any file the holder's own reconcile offer of this content created.
 */
function rollbackFamily(
  ledger: GhostLedger,
  hash: ContentHash,
  holder: DeviceId,
  scope: LogicalFileId | null = null,
): ReadonlySet<FileId> {
  const family = new Set<FileId>();
  for (const commit of ledger.log.commits) {
    const sent = ledger.sentOperation(commit.operationId);
    if (sent?.device !== holder || sent.contentHash !== hash) continue;
    // The holder offers the bytes again: its operation came after a rollback that removed them,
    // and, when a version is being judged, it did not carry a version of another logical file. Equal bytes
    // that an earlier or unrelated operation of the holder put on another file restore nothing.
    const at = sent.at;
    if (
      !ledger.log.rollbacks.some(
        (rollback) =>
          rollback.at < at && rollback.removedHashes.some((r) => r.contentHash === hash),
      )
    ) {
      continue;
    }
    if (
      scope !== null &&
      sent.provenance !== null &&
      ledger.identity.canonical(sent.provenance.logical) !== ledger.identity.canonical(scope)
    ) {
      continue;
    }
    for (const revision of commit.revisions) {
      if (revision.contentHash === hash) family.add(revision.file);
    }
  }
  for (const rollback of ledger.log.rollbacks) {
    for (const revisionId of rollback.removedRevisions) {
      const revision = ledger.revision(revisionId);
      if (revision === null || revision.contentHash !== hash) continue;
      family.add(revision.file);
      const logical = ledger.identity.linkOf(revision.file);
      if (logical === null) continue;
      for (const file of ledger.identity.familyOf(logical)) family.add(file);
    }
  }
  return family;
}

/**
 * Decision T (2026-11-23; seeds 177, 57, 367 for INV-7 and 127, 217, 437, 747, 167, 457, 647 for
 * INV-10): restoring an older server store removes revisions no machine chose to remove, and INV-2
 * already says what is owed afterwards. The same rules excuse INV-7's latest version and INV-10's
 * diverged version or conflict copy. A rollback after the version came to be removed a revision of
 * the version's own family holding these bytes. If no device held the bytes at that rollback, in a
 * local file or its queue, or every holder was released as INV-2 releases it (the user overwrote
 * or deleted the content before the device offered it, or a fault destroyed that device's store),
 * nothing can bring them back and nothing is owed. If a holder remains, it must offer them again:
 * they must be reachable on a file its own offer created, a file the rollback took them from, or a
 * recorded copy of one (`rollbackFamily`). A version no rollback removed, bytes a rollback took
 * only from an unrelated file, and a remaining holder whose bytes are not reachable keep the
 * finding.
 */
export function rollbackExcuses(
  state: TrueState,
  ledger: GhostLedger,
  version: { readonly logical: LogicalFileId },
  hash: ContentHash,
  after: number,
): boolean {
  const family = ledger.identity.familyOf(version.logical);
  const applicable = ledger.log.rollbacks.filter(
    (rollback) =>
      rollback.at > after &&
      rollback.removedHashes.some((removed) => removed.contentHash === hash) &&
      rollback.removedRevisions.some((revisionId) => {
        const revision = ledger.revision(revisionId);
        return revision !== null && revision.contentHash === hash && family.has(revision.file);
      }),
  );
  if (applicable.length === 0) return false;
  const holder = rollbackObligation(state, ledger, hash, applicable);
  if (holder === null) return true;
  const restored = rollbackFamily(ledger, hash, holder, version.logical);
  return familyReachabilityProblem(state.server, hash, restored) === null;
}

/**
 * True when the server still holds these bytes, readable, on the very revision a valid result for
 * this operation named as the operation's content (FR-040): the revision the operation committed,
 * or the file's current revision that an `already-present` answer named (Table C row 3, Table K
 * rows 2 to 4). The server then keeps the acknowledged version where it told the device it is, so
 * that revision's file is the version's own server file whatever file the ledger had linked the
 * user's local file to before the answer: a copy another device's operation made of the same bytes
 * (seed 136), or a file a restore put there (seed 227). A result naming a revision nothing binds to
 * the operation, a named revision no longer retained, bytes only some other revision holds, and any
 * result for an operation that itself named a file (review finding C-1) do not count.
 */
function namedRevisionHolds(
  ledger: GhostLedger,
  operationId: Acknowledgement["operationId"],
  hash: ContentHash,
  index: ServerIndex,
): boolean {
  // Only an operation that named a path and no file leaves the choice of file to the server (a
  // create or a reconcile offer). An operation on a file is held to that file and its copies.
  if (ledger.sentOperation(operationId)?.file !== null) return false;
  const retained = index.revisions.get(hash) ?? [];
  const named = ledger.log.acknowledgements.some(
    (ack) =>
      ack.operationId === operationId &&
      isAcknowledgingOutcome(ack.outcome) &&
      ack.binding !== null &&
      ack.revisionHash === hash &&
      retained.some((revision) => revision.revisionId === ack.revision),
  );
  return named && blobProblem(index.blobs.get(hash), hash) === null;
}

/**
 * Whether a retained, readable revision the ledger realized for this version's own user save, by the
 * version itself or one with the same duty root (`realizedByRoot`), holds these bytes: the same bytes
 * of the same save, wherever an unobserved move took the local file since (decision F; seed 2229).
 * `only` names the one revision asked about, or null for any.
 */
function heldAsOwnSave(
  state: TrueState,
  ledger: GhostLedger,
  version: VersionRef,
  hash: ContentHash,
  only: RevisionId | null,
): boolean {
  return [...ledger.identity.realizedByRoot(version.version)].some((id) => {
    if (only !== null && id !== only) return false;
    const held = state.server.revisions.find((revision) => revision.revisionId === id);
    if (held === undefined || held.contentHash !== hash) return false;
    return familyReachabilityProblem(state.server, hash, new Set([held.file])) === null;
  });
}

/** `heldAsOwnSave` of the very revision a valid result of the operation named. */
function namedOwnSave(
  state: TrueState,
  ledger: GhostLedger,
  ack: Acknowledgement,
  version: VersionRef | null,
  hash: ContentHash,
): boolean {
  if (version === null || ack.binding === null || ack.revisionHash !== hash) return false;
  return heldAsOwnSave(state, ledger, version, hash, ack.revision);
}

/** INV-2, asserted at every step and at quiescence. */
export function checkInv2(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const acknowledged = acknowledgedHashes(ledger);
  // The index is read from the revisions and blobs alone, which a snapshot never changes in place.
  const { revisions, blobs } = state.server;
  const index = memo.part("inv2-index", [revisions, blobs], () => indexServer(state.server));
  const families = familyCacheForCheck(memo);

  for (const ack of ledger.log.acknowledgements) {
    if (!isAcknowledgingOutcome(ack.outcome)) continue;
    for (const { hash, family, version } of acknowledgedDuties(ledger, ack, families)) {
      // A rollback after the result took the hash, or one just before it took the very revision
      // the result names: the result was on its way when the server came back from an older
      // store (seed 437). Either way the rollback rules below judge the hash from here on.
      const later = ledger.log.rollbacks.filter(
        (r) =>
          (r.at > ack.at || r.removedRevisions.includes(ack.revision)) &&
          r.removedHashes.some((removed) => removed.contentHash === hash),
      );
      if (later.length > 0) continue;
      const problem = familyReachabilityProblem(state.server, hash, family, index);
      if (problem === null) continue;
      if (namedRevisionHolds(ledger, ack.operationId, hash, index)) continue;
      if (namedOwnSave(state, ledger, ack, version, hash)) continue;
      if (version !== null && retentionExempts(state.server, ledger, version, hash)) continue;
      out.push(
        finding(
          "INV-2",
          "acknowledged-hash",
          `acknowledged hash ${hash} of operation ${ack.operationId} is lost: ${problem}`,
        ),
      );
    }
  }

  const removedHashes = new Set<ContentHash>();
  for (const rollback of ledger.log.rollbacks) {
    for (const removed of rollback.removedHashes) removedHashes.add(removed.contentHash);
  }
  for (const hash of removedHashes) {
    const ackAt = acknowledged.get(hash) ?? -1;
    const applicable = ledger.log.rollbacks.filter((r) => r.at > ackAt);
    const holder = rollbackObligation(state, ledger, hash, applicable);
    if (holder === null) continue;
    const family = rollbackFamily(ledger, hash, holder);
    const problem = familyReachabilityProblem(state.server, hash, family);
    if (problem !== null) {
      out.push(
        finding(
          "INV-2",
          "rollback-holder",
          `hash ${hash} removed by a rollback is still held by device ${holder} but is not reachable: ${problem}`,
        ),
      );
    }
  }

  const removedUndoPoints = new Set(ledger.log.rollbacks.flatMap((r) => r.removedUndoPoints));
  const deleted = new Set(ledger.log.undoPointDeletions.map((d) => d.undoPoint));
  for (const undoPoint of ledger.log.undoPoints) {
    if (deleted.has(undoPoint.undoPoint) || removedUndoPoints.has(undoPoint.undoPoint)) continue;
    for (const revisionId of undoPoint.neededRevisions) {
      const revision = state.server.revisions.find((r) => r.revisionId === revisionId);
      const problem =
        revision === undefined
          ? "the revision is gone"
          : blobProblem(
              state.server.blobs.find((b) => b.contentHash === revision.contentHash),
              revision.contentHash,
            );
      if (problem !== null) {
        out.push(
          finding(
            "INV-2",
            "undo-point",
            `undo point ${undoPoint.undoPoint} needs revision ${revisionId}: ${problem}`,
          ),
        );
      }
    }
  }
  return out;
}

function heldOnDevice(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  version: DivergedVersion,
): boolean {
  const hash = version.contentHash;
  const logical = version.version?.logical ?? null;
  const path = logical === null ? null : ledger.identity.pathOf(logical, device.device);
  return device.items.some(
    (item) =>
      item.kind === "held" &&
      item.contentHash === hash &&
      item.path === path &&
      device.files.some((f) => f.path === item.path && f.contentHash === hash) &&
      ledger.log.causes.some(
        (cause) =>
          cause.kind === "held-local" &&
          cause.device === device.device &&
          cause.path === item.path &&
          cause.contentHash === hash &&
          cause.epoch === state.server.currentEpoch &&
          ledger.causeInForce(cause),
      ),
  );
}

/**
 * A version the ledger made where a file stood after a move it never took in (decision F) has no
 * save of its own: it is the user's save that carries its duty (`dutyRoot`), in the file it became
 * (seed 2856). Null when no user save does.
 */
function unobservedSaveOf(ledger: GhostLedger, held: VersionRef): UserSave | null {
  const { identity } = ledger;
  const version = identity.version(held.version);
  const root = userSaveOf(ledger, { ...held, version: identity.dutyRoot(held.version) });
  if (version === null || root === null || root.contentHash !== version.contentHash) return null;
  const { path, at } = version;
  return { ...root, path, at, logical: identity.canonical(held.logical), version: held.version };
}

/** Whether a diverged version's loss is one INV-7 also exempts. Both use the same predicate. */
function divergedLossExempt(
  state: TrueState,
  ledger: GhostLedger,
  version: DivergedVersion,
): boolean {
  const held = version.version;
  if (held === null) return false;
  const save = userSaveOf(ledger, held) ?? unobservedSaveOf(ledger, held);
  return save !== null && versionLossExempt(state, ledger, save);
}

/** INV-10, asserted at quiescence and at each confirmed removal. */
export function checkInv10(state: TrueState, ledger: GhostLedger): InvariantFinding[] {
  const out: InvariantFinding[] = [];

  if (state.quiescent) {
    for (const version of ledger.log.diverged) {
      const hash = version.contentHash;
      const held = version.version;
      if (
        held !== null &&
        familyReachabilityProblem(state.server, hash, familyOfVersion(ledger, held)) === null
      ) {
        continue;
      }
      if (held !== null && heldAsOwnSave(state, ledger, held, hash, null)) continue;
      if (held !== null && retentionExempts(state.server, ledger, held, hash)) continue;
      const device = state.devices.find((d) => d.device === version.device);
      if (device !== undefined && heldOnDevice(state, ledger, device, version)) continue;
      // Decision U (user-choices seed 426): the file that holds it left the synced set under the user's
      // standing rule and lies there, as INV-7 accepts (`movedUnderStandingRule`).
      const own = held === null ? null : userSaveOf(ledger, held);
      if (device !== undefined && own !== null && movedUnderStandingRule(ledger, device, own)) {
        continue;
      }
      if (divergedLossExempt(state, ledger, version)) continue;
      if (held !== null && rollbackExcuses(state, ledger, held, hash, version.at)) continue;
      out.push(
        finding(
          "INV-10",
          "diverged-version",
          `diverged version ${version.contentHash} from device ${version.device} (${version.cause}) is neither reachable on the server nor a held item the ledger can confirm`,
        ),
      );
    }
  }

  for (const device of state.devices) {
    const used = new Set<RemoveLocalCopyChoice>();
    for (const removal of removalsInOrder(device)) {
      const justified = justifyHeldRemoval(ledger, device.device, removal, used);
      if (!justified.ok) continue;
      const atRemoval = blobProblem(removal.serverBytes, removal.contentHash);
      if (atRemoval !== null) {
        out.push(
          finding(
            "INV-10",
            "removal-unreadable",
            `device ${device.device} removed held ${removal.contentHash} while ${atRemoval}`,
          ),
        );
      }
      if (state.nowMs >= justified.confirmation.pinnedUntilMs) continue;
      const now = reachabilityProblem(state.server, removal.contentHash);
      if (now !== null) {
        out.push(
          finding(
            "INV-10",
            "pinned-window",
            `held ${removal.contentHash} removed by device ${device.device} must stay readable until ${justified.confirmation.pinnedUntilMs}, but ${now}`,
          ),
        );
      }
    }
  }
  return out;
}
