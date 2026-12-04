/**
 * INV-7 `latest-at-quiescence`, decisions F2 and AM (FR-044, FR-119; seed 3023): bytes the user
 * moved, unobserved, onto the path of a refused file that had left it, which the device withholds as
 * the refused file's own.
 */
import type { VaultPath } from "@obsidockd/protocol";
import type { GhostLedger, UserSave } from "../ghost/ledger.js";
import type { TrueDevice } from "./types.js";

/**
 * True when the bytes of this version, which a user move the device never took in carried to
 * another path, are kept there for a standing refusal. All must hold: the local file at that path
 * still holds exactly these bytes; the user moved the file there and the device did not take that
 * move in (decision F); the server had refused, before that move, an operation of this device on a
 * file at that path, and the refusal stands; the ledger itself places what stands at the path as
 * that refused file (decision F2: a file found where another file left continues it), and the device
 * keeps that file bound there; the device never recorded the version; and the user has moved no file
 * away from the path since. To the device these are the refused file's content, which FR-044 keeps in
 * the local file, reports and does not send (decision AM). A refusal of another file, one that
 * ended, a move the device took in, and other bytes keep the finding.
 */
export function carriedVersionWithheld(
  ledger: GhostLedger,
  device: TrueDevice,
  save: UserSave,
): boolean {
  if (save.device !== device.device) return false;
  const { identity } = ledger;
  const root = identity.dutyRoot(save.version);
  const recorded = ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === device.device &&
      edit.version !== null &&
      identity.dutyRoot(edit.version.version) === root,
  );
  if (recorded) return false;
  return identity
    .carriedOn(device.device, save.version)
    .some((path) => withheldAt(ledger, device, save, path));
}

function withheldAt(
  ledger: GhostLedger,
  device: TrueDevice,
  save: UserSave,
  path: VaultPath,
): boolean {
  const { identity, log } = ledger;
  const local = device.files.find((f) => f.path === path)?.contentHash;
  if (local !== save.contentHash) return false;
  const move = log.moves.findLast((m) => m.device === device.device && m.toPath === path);
  if (move === undefined || move.logical === null || !ledger.isUnobserved(move)) return false;
  if (!identity.sameOrMoveCopyOf(move.logical, save.logical)) return false;
  const left = log.moves.some(
    (m) => m.device === device.device && m.at > move.at && m.fromPath === path,
  );
  if (left) return false;
  const there = identity.occupant(device.device, path);
  if (there === null) return false;
  return log.causes.some(
    (cause) =>
      (cause.kind === "path-outcome" || cause.kind === "not-representable") &&
      cause.device === device.device &&
      cause.path === path &&
      cause.file !== null &&
      cause.at < move.at &&
      ledger.causeInForce(cause) &&
      identity.linkOf(cause.file) === there.logical &&
      device.bindings.some((b) => b.file === cause.file && b.path === path),
  );
}
