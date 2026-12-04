/**
 * Bytes the user moved, unobserved, onto a path the device's own standing selective-sync rule covers
 * (seed 776, 2026-11-22). Shared by INV-1 (`selectiveSyncStands`) and INV-7 (latest-at-quiescence).
 */
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { type GhostLedger, pathRuleCovers, type UserSave } from "../ghost/ledger.js";
import type { TrueDevice } from "./types.js";

/** When the earliest selective-sync rule of this device still in force covering `path` began. */
function ruleBegan(ledger: GhostLedger, device: TrueDevice, path: VaultPath): number | null {
  const since = ledger.log.causes
    .filter(
      (cause) =>
        cause.kind === "selective-sync" &&
        cause.device === device.device &&
        pathRuleCovers(cause.pathRule, path) &&
        ledger.causeInForce(cause),
    )
    .map((cause) => cause.at);
  return since.length === 0 ? null : Math.min(...since);
}

/** Whether the device's store had a queue item of this version before `began`. */
function recordedBefore(ledger: GhostLedger, save: UserSave, began: number): boolean {
  const root = ledger.identity.dutyRoot(save.version);
  return ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === save.device &&
      edit.at < began &&
      edit.version !== null &&
      ledger.identity.dutyRoot(edit.version.version) === root,
  );
}

/**
 * True when the local file at `path` holds exactly this user version, and the ledger traces it
 * there through a user move the device never took in (decision F, `judgeUnobserved`: the move left
 * the version's bytes at `path` in a file of their own, `carriedOn`), and the device's own rule
 * covering `path` stands, and the device had recorded no queue item of that version before the rule
 * began. The device then meets those bytes first under its rule, at a path it excludes: they are the
 * user's own work there, which it rightly keeps and does not send, as for a save at that path after
 * the rule began. Once the rule ends the difference must be resolved or reported.
 */
export function carriedUnderStandingRule(
  ledger: GhostLedger,
  device: TrueDevice,
  save: UserSave,
  path: VaultPath,
): boolean {
  if (save.device !== device.device) return false;
  const local = device.files.find((f) => f.path === path)?.contentHash;
  if (local !== save.contentHash) return false;
  const began = ruleBegan(ledger, device, path);
  if (began === null) return false;
  const { identity } = ledger;
  if (!identity.carriedOn(device.device, save.version).includes(path)) return false;
  if (recordedBefore(ledger, save, began)) return false;
  return ledger.log.moves.some(
    (move) =>
      move.device === device.device &&
      move.toPath === path &&
      move.logical !== null &&
      ledger.isUnobserved(move) &&
      identity.sameOrMoveCopyOf(move.logical, save.logical),
  );
}

/** Whether some user version of this device explains the bytes at `path` that way. */
export function carriedHereUnderStandingRule(
  ledger: GhostLedger,
  device: TrueDevice,
  path: VaultPath,
  local: ContentHash | undefined,
): boolean {
  if (local === undefined) return false;
  return ledger
    .versions(device.device)
    .some(
      (save) => save.contentHash === local && carriedUnderStandingRule(ledger, device, save, path),
    );
}

/**
 * Decision U (2026-11-23, seed 927; decision M family): the user moved the file holding this
 * version into a folder the device's own selective-sync rule excluded at that time. From that move
 * on the file is local only (FR-045). The device owes the server a delete of the file's server
 * file, and a cold start that discards that delete unsent (FR-068) leaves the file local and
 * unsynced; its content was never the server's to hold. The version is held by the excluded local
 * file when all hold: the ledger recorded the user's own move of this logical file, after the
 * save, to a path outside the synced set that carried exactly these bytes there; a rule of this
 * device covering that path began before the move and still stands; the local file at that path
 * still holds these bytes; and the user has not moved a file away from that path since. A folder
 * excluded only after the move, a rule that ended, other bytes at the path, and a file moved on
 * keep the finding.
 *
 * A folder excluded after the move counts where the move and the standing rule's beginning fell in one
 * cold-start reconcile, which records no event, and the device had recorded nothing of the version by
 * then: it first met the file at that path under its rule (user-choices seed 3).
 */
export function movedUnderStandingRule(
  ledger: GhostLedger,
  device: TrueDevice,
  save: UserSave,
): boolean {
  if (save.device !== device.device) return false;
  const { identity } = ledger;
  const logical = identity.canonical(save.logical);
  return ledger.log.moves.some((move) => {
    if (move.device !== device.device || move.at <= save.at) return false;
    if (move.logical === null || identity.canonical(move.logical) !== logical) return false;
    const began = ruleBegan(ledger, device, move.toPath);
    if (began === null) return false;
    if (began >= move.at) {
      if (!ledger.reconcileOpenThrough(device.device, move.at, began)) return false;
      if (recordedBefore(ledger, save, began)) return false;
    } else if (!move.leavesSyncedSet || (move.localHash ?? null) !== save.contentHash) return false;
    const local = device.files.find((f) => f.path === move.toPath)?.contentHash;
    if (local !== save.contentHash) return false;
    return !ledger.log.moves.some(
      (later) =>
        later.device === device.device && later.at > move.at && later.fromPath === move.toPath,
    );
  });
}

/**
 * Decision M (user-choices seeds 506, 679 and 722): the user moved a file to `path`, and a standing rule
 * covering it began, in one cold-start reconcile, which records no event. The device first met the file
 * there under its rule, at a path it excludes, so it keeps it unbound and sends nothing of it. The
 * ledger has that file, or the copy of it an unobserved move left, at the path with exactly the bytes
 * there.
 */
export function movedThereInReconcile(
  ledger: GhostLedger,
  device: TrueDevice,
  path: VaultPath,
  local: ContentHash | undefined,
): boolean {
  const began = ruleBegan(ledger, device, path);
  const { identity } = ledger;
  const there = identity.occupant(device.device, path);
  if (began === null || local === undefined || there === null) return false;
  if (identity.version(there.version)?.contentHash !== local) return false;
  return ledger.log.moves.some(
    (move) =>
      move.device === device.device &&
      move.toPath === path &&
      move.at < began &&
      move.logical !== null &&
      identity.sameOrMoveCopyOf(there.logical, move.logical) &&
      ledger.reconcileOpenThrough(device.device, move.at, began),
  );
}

/**
 * Decisions I and M (user-choices seeds 49, 691 and 898): a cold-start reconcile, which ends every
 * binding, began under a standing rule covering `path`, or the rule began before it finished, and the
 * local file there stood there since before it, with
 * content the server has held as that file's: content the device wrote, or the user's acknowledged save.
 * The server has the file elsewhere by now, as by a move the device never applied or one of the user's
 * the reconcile discarded, so the reconcile binds it there and leaves this file where the rules exclude
 * it, unbound. Nothing of it is owed the server while the rule stands.
 */
export function unboundByReconcileUnderRule(
  ledger: GhostLedger,
  device: TrueDevice,
  path: VaultPath,
  local: ContentHash | undefined,
): boolean {
  const began = ruleBegan(ledger, device, path);
  const { identity } = ledger;
  const there = identity.occupant(device.device, path);
  const version = there === null ? null : identity.version(there.version);
  if (began === null || local === undefined || there === null || version === null) return false;
  if (version.contentHash !== local || identity.fileOf(there.logical) === null) return false;
  if (version.origin !== "applied" && identity.realizedBy(version.version).size === 0) {
    return false;
  }
  return ledger.log.reconcileStarts.some(
    (start) =>
      start.device === device.device &&
      !ledger.log.reconcileFinishes.some(
        (end) => end.device === device.device && end.at > start.at && end.at < began,
      ) &&
      identity.stoodThrough(device.device, path, start.at, Number.POSITIVE_INFINITY) &&
      version.at < start.at,
  );
}

/**
 * FR-073, FR-045 (user-choices seed 1176): the device itself moved the local file holding exactly this
 * version from where it was saved to the path of the conflict copy its own operation became, as the
 * harness saw (`localMoves`), and a standing rule of the device covers that path. The device's store was
 * destroyed under the rule, with what it had queued of the version, and the file lies there with exactly
 * these bytes: the device sends nothing of it while the rule stands.
 */
export function copyUnderRuleAtDestruction(
  ledger: GhostLedger,
  device: TrueDevice,
  save: UserSave,
): boolean {
  if (save.device !== device.device) return false;
  // The same where the user moved that file there, or a file of its bytes a move the device never took in
  // left of it, and moved it on no further (user-choices seeds 76 and 116).
  const { identity } = ledger;
  const byUser = ledger.log.moves.filter(
    (move) =>
      move.logical !== null &&
      identity.sameOrMoveCopyOf(move.logical, save.logical) &&
      !ledger.log.moves.some(
        (later) =>
          later.device === device.device && later.at > move.at && later.fromPath === move.toPath,
      ),
  );
  const byDevice = ledger.log.localMoves.filter(
    (move) => move.fromPath === save.path && move.contentHash === save.contentHash,
  );
  return [...byDevice, ...byUser].some((move) => {
    if (move.device !== device.device || move.at <= save.at) return false;
    const began = ruleBegan(ledger, device, move.toPath);
    if (began === null) return false;
    if (device.files.find((f) => f.path === move.toPath)?.contentHash !== save.contentHash)
      return false;
    return ledger.log.storesDestroyed.some((e) => e.device === device.device && e.at > began);
  });
}

/** Whether the bytes of this version, carried elsewhere by an unobserved move, are kept that way. */
export function carriedVersionKeptUnderRule(
  ledger: GhostLedger,
  device: TrueDevice,
  save: UserSave,
): boolean {
  return ledger.identity
    .carriedOn(device.device, save.version)
    .some((path) => carriedUnderStandingRule(ledger, device, save, path));
}
