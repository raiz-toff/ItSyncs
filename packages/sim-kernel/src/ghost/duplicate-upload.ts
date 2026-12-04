/**
 * The duplicate-upload rule (G5, contract section 12): the content of one local file is on the
 * server already, as a live server file the device was told its own operation made or changed, and
 * the device uploads the same version of the same local file again as a brand-new file.
 *
 * Every record is the harness's: the commit in the true store, the two operations as they crossed the
 * wire, the acknowledgement as it was handed to the device, the reads and stays of the vault double.
 * Nothing compares bytes: the two operations carry the same version by their provenance (G4).
 *
 * The rule asks the device to remember what it was told, so it stops where a decision lets it forget
 * (a reconcile begun since, a destroyed store, a rollback, an exclusion over the file) and where the
 * user acted on the local file in between, which ends the one stay it asks for.
 */
import type { DeviceId, FileId, OperationId, VaultPath } from "@obsidockd/protocol";
import type {
  Acknowledgement,
  CommitRecord,
  CommittedRevision,
  LedgerLog,
  LedgerTime,
  SentOperation,
  VersionId,
} from "./ledger.js";

/** What the rule reads of the ledger. */
export interface DuplicateUploadFacts {
  readonly log: LedgerLog;
  sentOperation(operationId: OperationId): SentOperation | null;
  revision(revisionId: CommittedRevision["revisionId"]): CommittedRevision | null;
  lineOf(file: FileId): readonly CommittedRevision[];
  /** Whether one stay of a local file at this path on this device spans the two times. */
  stoodThrough(device: DeviceId, path: VaultPath, since: LedgerTime, until: LedgerTime): boolean;
  /** Whether a selective-sync rule of the device covered the path at any time between the two. */
  excludedBetween(device: DeviceId, path: VaultPath, since: LedgerTime, until: LedgerTime): boolean;
  /** When the harness recorded the save that made this version, or null when it knows none. */
  savedAt(version: VersionId): LedgerTime | null;
  validAcknowledgement(ack: Acknowledgement): boolean;
}

/** The server file that held the uploaded version already, and where its local file stood. */
export interface DuplicateUpload {
  readonly file: FileId;
  readonly path: VaultPath;
}

/**
 * When the device took the local file up for the operation: when it durably queued the content, or
 * sent it. A reconcile offer repeats queued content, so it is decided when it is sent.
 */
function takenUpAt(facts: DuplicateUploadFacts, sent: SentOperation): LedgerTime {
  if (sent.kind === "reconcile-offer") return sent.at;
  const queued = facts.log.editsRecorded.find(
    (edit) => edit.device === sent.device && edit.operationId === sent.operationId,
  );
  return queued?.at ?? sent.at;
}

/** The device was not let forget its bindings, and the server kept its history, between the two. */
function remembered(
  facts: DuplicateUploadFacts,
  device: DeviceId,
  since: LedgerTime,
  until: LedgerTime,
): boolean {
  const between = (event: { readonly at: LedgerTime }): boolean =>
    event.at > since && event.at < until;
  const { log } = facts;
  return (
    !log.reconcileStarts.some((r) => r.device === device && between(r)) &&
    !log.reconcileRestarts.some((r) => r.device === device && between(r)) &&
    !log.storesDestroyed.some((s) => s.device === device && between(s)) &&
    !log.rollbacks.some(between)
  );
}

/**
 * Where one local file stood from `since` to `until`, holding `version` when the device read it after
 * it was told (`told`). A
 * file a rule of the device covered at any time since it was saved may be a new local file once the
 * rule ends (decisions I and M), and the device learns of the end only when it next reads its rules.
 */
function stoodAt(
  facts: DuplicateUploadFacts,
  device: DeviceId,
  version: VersionId,
  since: LedgerTime,
  told: LedgerTime,
  until: LedgerTime,
): VaultPath | null {
  const saved = facts.savedAt(version) ?? since;
  const read = facts.log.vaultReads.find(
    (r) =>
      r.device === device &&
      r.at > told &&
      r.at <= until &&
      r.version?.version === version &&
      facts.stoodThrough(device, r.path, since, until) &&
      !facts.excludedBetween(device, r.path, saved, until),
  );
  return read?.path ?? null;
}

/**
 * The live server file that already held the version this commit's brand-new file was made of, by an
 * operation of the same device acknowledged to it before it took the local file up again, or null
 * when the commit repeats nothing.
 */
export function duplicateUpload(
  facts: DuplicateUploadFacts,
  commit: CommitRecord,
  revision: CommittedRevision,
): DuplicateUpload | null {
  if (revision.origin !== "device" || revision.lineBefore.length > 0) return null;
  const sent = facts.sentOperation(commit.operationId);
  if (sent === null || sent.provenance === null) return null;
  if (sent.kind !== "create" && sent.kind !== "conflict-copy" && sent.kind !== "reconcile-offer") {
    return null;
  }
  const { device, provenance } = sent;
  const takenUp = takenUpAt(facts, sent);
  for (const ack of facts.log.acknowledgements) {
    if (ack.at >= takenUp) break;
    if (ack.device !== device || ack.operationId === sent.operationId) continue;
    if (ack.binding !== "this-operation" || !facts.validAcknowledgement(ack)) continue;
    const first = facts.sentOperation(ack.operationId);
    if (first?.provenance?.version !== provenance.version) continue;
    // A queued operation is offered at its own path, and the moves behind it are discarded (FR-068):
    // the local file where the user moved it is another offer (decision J), never the same one.
    if (first.kind === "reconcile-offer" && first.path !== sent.path) continue;
    const held = facts.revision(ack.revision);
    if (held === null || held.file === revision.file) continue;
    const line = facts.lineOf(held.file);
    if (!line.includes(held) || line.at(-1)?.state !== "live") continue;
    // Deleted since, the local file is a new one (FR-074, decision AD), also after a revival.
    if (line.some((r) => r.commitAt > held.commitAt && r.state === "deleted")) continue;
    if (!remembered(facts, device, ack.at, takenUp)) continue;
    // The answer is about the local file where it stood when the first operation was sent: one the
    // user moved on before the answer arrived may be a file of its own (decisions AT and AL).
    const path = stoodAt(facts, device, provenance.version, first.at, ack.at, takenUp);
    if (path !== null) return { file: held.file, path };
  }
  return null;
}
