/** Helpers shared by the invariant checkers. Nothing here comes from a core. */
import type {
  ContentHash,
  DeviceId,
  FileId,
  OperationId,
  RevisionId,
  VaultPath,
} from "@obsidockd/protocol";
import {
  type Acknowledgement,
  type CommitRecord,
  type CommittedRevision,
  type GhostLedger,
  type HeldConfirmation,
  isValidAcknowledgement,
  type LogicalFileId,
  type PlainValue,
  pathRuleCovers,
  type RemoveLocalCopyChoice,
  type SentOperation,
  type ServerOriginDelete,
  type StoreDestroyed,
  type UserDelete,
  type UserMove,
  type UserSave,
  type VersionId,
  type VersionRef,
} from "../ghost/ledger.js";
import { type Memo, NO_MEMO } from "../memo.js";
import { shortcutOn } from "./shortcuts.js";
import type {
  InvariantFinding,
  InvariantId,
  LocalRemoval,
  TrueBlob,
  TrueDevice,
  TrueRevision,
  TrueServer,
  TrueState,
} from "./types.js";

export function finding(invariant: InvariantId, clause: string, message: string): InvariantFinding {
  return { invariant, clause, message };
}

/** Orders two values, for a comparison that must not depend on the order a store lists them in. */
function order<T extends bigint | string>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Whether `a` is newer than `b` in their file's line: the higher ordinal, then the later sequence,
 * then the higher ID, so a faulty store that repeats an ordinal still has one current revision.
 */
function newerThan(a: TrueRevision, b: TrueRevision): boolean {
  return (a.ordinal - b.ordinal || order(a.seq, b.seq) || order(a.revisionId, b.revisionId)) > 0;
}

/** A file's current revision: the highest ordinal in its line. */
export function latestRevisions(server: TrueServer): Map<FileId, TrueRevision> {
  const latest = new Map<FileId, TrueRevision>();
  for (const revision of server.revisions) {
    const current = latest.get(revision.file);
    if (current === undefined || newerThan(revision, current)) {
      latest.set(revision.file, revision);
    }
  }
  return latest;
}

/** The live files the journal's revisions describe. */
export function liveFiles(server: TrueServer): TrueRevision[] {
  return [...latestRevisions(server).values()].filter((revision) => revision.state === "live");
}

/** Null when the blob holds readable bytes that match the hash, otherwise why it does not. */
export function blobProblem(blob: TrueBlob | null | undefined, hash: ContentHash): string | null {
  if (blob === null || blob === undefined) return "the server stores no bytes for it";
  if (!blob.readable) return "its stored bytes cannot be read";
  if (blob.bytesHash !== hash) return `its stored bytes hash to ${String(blob.bytesHash)}`;
  return null;
}

/**
 * Null when the hash is reachable on the server: a retained revision names it, as a current file, a
 * history entry or a conflict copy, and its bytes can be read and match. Bytes alone do not count.
 */
export function reachabilityProblem(server: TrueServer, hash: ContentHash): string | null {
  if (!server.revisions.some((revision) => revision.contentHash === hash)) {
    return "no retained revision names it";
  }
  return blobProblem(
    server.blobs.find((blob) => blob.contentHash === hash),
    hash,
  );
}

/**
 * Null when the hash is reachable on one of these files. Bytes that only another file holds do not
 * count, because identical content across files is common (templates, boilerplate, empty files).
 */
export function familyReachabilityProblem(
  server: TrueServer,
  hash: ContentHash,
  family: ReadonlySet<FileId>,
  index: ServerIndex = indexServer(server, [hash]),
): string | null {
  const named = (index.revisions.get(hash) ?? []).some((revision) => family.has(revision.file));
  if (!named) return "no retained revision of its own file names it";
  return blobProblem(index.blobs.get(hash), hash);
}

/** The server's revisions and first blob for each hash, for a check that asks about many hashes. */
export interface ServerIndex {
  readonly revisions: ReadonlyMap<ContentHash, readonly TrueRevision[]>;
  readonly blobs: ReadonlyMap<ContentHash, TrueBlob>;
}

/** Indexes the server's revisions and blobs, for these hashes only, or for every hash with none. */
export function indexServer(server: TrueServer, only?: readonly ContentHash[]): ServerIndex {
  const wanted = only === undefined ? null : new Set(only);
  const revisions = new Map<ContentHash, TrueRevision[]>();
  for (const revision of server.revisions) {
    if (wanted !== null && !wanted.has(revision.contentHash)) continue;
    const known = revisions.get(revision.contentHash);
    if (known === undefined) revisions.set(revision.contentHash, [revision]);
    else known.push(revision);
  }
  const blobs = new Map<ContentHash, TrueBlob>();
  for (const blob of server.blobs) {
    if (wanted !== null && !wanted.has(blob.contentHash)) continue;
    if (!blobs.has(blob.contentHash)) blobs.set(blob.contentHash, blob);
  }
  return { revisions, blobs };
}

// Duties are keyed by version (G2). A hash is only evidence used to compare bytes.

/** The version a user save created, by its ID. */
function saveOf(ledger: GhostLedger, version: VersionId): UserSave | null {
  return ledger.log.saves.find((save) => save.version === version) ?? null;
}

/** The server files that may hold this version: its own file and the copies recorded of it. */
export function familyOfVersion(ledger: GhostLedger, version: VersionRef): ReadonlySet<FileId> {
  return ledger.identity.familyOf(version.logical);
}

/**
 * Each logical file's family, as `familyOfVersion` finds it, kept for one check only. The ledger
 * stands still during a check, so every answer is the one a fresh search would give.
 */
export type FamilyCache = Map<LogicalFileId, ReadonlySet<FileId>>;

/** A fresh cache for one check, or none without the checkpoint memo or with the shortcut off. */
export function familyCacheForCheck(memo: Memo): FamilyCache | undefined {
  return shortcutOn(memo, "familyCache") ? new Map() : undefined;
}

/** `familyOfVersion`, through the check's cache when it has one. */
export function familyIn(
  ledger: GhostLedger,
  version: VersionRef,
  families: FamilyCache | undefined,
): ReadonlySet<FileId> {
  if (families === undefined) return familyOfVersion(ledger, version);
  const known = families.get(version.logical);
  if (known !== undefined) return known;
  const family = familyOfVersion(ledger, version);
  families.set(version.logical, family);
  return family;
}

/** The version an operation carried, from the read that returned its bytes (G4). */
export function provenanceOfOperation(
  ledger: GhostLedger,
  operationId: OperationId,
): VersionRef | null {
  return ledger.sentOperation(operationId)?.provenance ?? null;
}

/**
 * Whether this acknowledgement discharges this version. The operation must carry this version, and
 * the revision it names must be on this version's own file or a conflict copy of it.
 */
function discharges(
  ledger: GhostLedger,
  ack: Acknowledgement,
  version: VersionRef,
  families?: FamilyCache,
): boolean {
  if (!isValidAcknowledgement(ack) || ack.binding === null) return false;
  const carried = provenanceOfOperation(ledger, ack.operationId);
  if (carried === null) return false;
  const { identity } = ledger;
  if (identity.dutyRoot(carried.version) !== identity.dutyRoot(version.version)) return false;
  // The acknowledged content must be this version's bytes. For a merge, that is the device's own.
  const acknowledged = ack.deviceVersionHash ?? ack.queuedHash;
  if (identity.version(version.version)?.contentHash !== acknowledged) return false;
  const named = ledger.revision(ack.revision);
  if (named === null) return false;
  if (familyIn(ledger, version, families).has(named.file)) return true;
  // Decision AW: the operation carried a `device-clone` copy of this version, or the version this
  // one is the copy of, and the revision is on that version's own file or a conflict copy of it.
  if (
    ledger
      .sameByClone(version.version)
      .some(
        (same) =>
          same.version === carried.version && familyIn(ledger, same, families).has(named.file),
      )
  ) {
    return true;
  }
  // Decision AW with decision F (seed 96): the clone copied the version the ledger put in this
  // one's place on this device, the same save under the same duty root, as after an unobserved
  // move (`realizedByRoot`, seed 646). The copy's own file then holds this version's bytes too.
  const own = identity.version(version.version);
  if (own === null || !familyIn(ledger, carried, families).has(named.file)) return false;
  return ledger.sameByClone(carried.version).some((source) => {
    const standIn = identity.version(source.version);
    return (
      standIn !== null &&
      source.version !== version.version &&
      standIn.device === own.device &&
      identity.dutyRoot(source.version) === identity.dutyRoot(version.version)
    );
  });
}

/**
 * Decision AW: whether these bytes are reachable on the family of a version that is this one by a
 * `device-clone` copy (`GhostLedger.sameByClone`). One realization on the server discharges the
 * duty for both devices, whichever of the two local files the server file was linked to.
 */
export function reachableByClone(
  state: TrueState,
  ledger: GhostLedger,
  version: VersionRef,
  hash: ContentHash,
): boolean {
  return ledger
    .sameByClone(version.version)
    .some(
      (same) =>
        familyReachabilityProblem(state.server, hash, familyOfVersion(ledger, same)) === null,
    );
}

/**
 * Whether the server held this version by this time: an acknowledgement discharged it, or the true
 * store held its bytes as its file's current revision while the device held them (R3-M8).
 */
function heldByServer(
  ledger: GhostLedger,
  version: VersionRef,
  after: number,
  before: number,
): boolean {
  const matched = ledger.identity.heldByServerAt(version.version);
  if (matched !== null && matched < before) return true;
  return ledger.log.acknowledgements.some(
    (ack) => ack.at > after && ack.at < before && discharges(ledger, ack, version),
  );
}

/**
 * The acknowledgements by the duty root of the version their operation carried, and apart those
 * whose operation carried none. An acknowledgement under another root can discharge nothing, so a
 * version is judged against its own root's and the rootless ones alone. Read once per check, while
 * the ledger stands still.
 */
export interface AcknowledgementsByRoot {
  readonly byRoot: ReadonlyMap<VersionId, readonly Acknowledgement[]>;
  readonly rootless: readonly Acknowledgement[];
  /** The check's family cache, when the shortcuts are on. */
  readonly families?: FamilyCache;
}

export function acknowledgementsByRoot(
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): AcknowledgementsByRoot {
  const byRoot = new Map<VersionId, Acknowledgement[]>();
  const rootless: Acknowledgement[] = [];
  for (const ack of ledger.log.acknowledgements) {
    const carried = provenanceOfOperation(ledger, ack.operationId);
    if (carried === null) {
      rootless.push(ack);
    } else {
      const root = ledger.identity.dutyRoot(carried.version);
      const known = byRoot.get(root);
      if (known === undefined) byRoot.set(root, [ack]);
      else known.push(ack);
    }
  }
  const families = familyCacheForCheck(memo);
  return families === undefined ? { byRoot, rootless } : { byRoot, rootless, families };
}
/** A valid acknowledgement of this version, on this device, of an operation on this same file. */
export function acknowledgedAfter(
  ledger: GhostLedger,
  version: UserSave,
  before = Number.POSITIVE_INFINITY,
  acks?: AcknowledgementsByRoot,
): boolean {
  const matched = ledger.identity.heldByServerAt(version.version);
  if (matched !== null && matched < before) return true;
  const matches = (ack: Acknowledgement): boolean =>
    (ack.device === version.device || ledger.cloneHolds(ack.device, version.device, version.at)) &&
    ack.at > version.at &&
    ack.at < before &&
    discharges(ledger, ack, version, acks?.families);
  const own =
    acks === undefined
      ? ledger.log.acknowledgements.some(matches)
      : acks.rootless.some(matches) ||
        (acks.byRoot.get(ledger.identity.dutyRoot(version.version)) ?? []).some(matches);
  if (own) return true;
  // Decision AW: a clone's inherited copy is the source's version, so its acknowledgement counts.
  const source = ledger.inheritedSave(version);
  return source !== null && acknowledgedAfter(ledger, source, before, acks);
}

/** What one acknowledgement obliges the server to keep, and on which files. */
export interface AcknowledgedDuty {
  readonly hash: ContentHash;
  readonly family: ReadonlySet<FileId>;
  readonly version: VersionRef | null;
}

/**
 * Each duty an acknowledging result creates. An operation with no provenance has already been
 * reported (G4), and its duty falls on the file it named, so a loss is still seen.
 */
export function acknowledgedDuties(
  ledger: GhostLedger,
  ack: Acknowledgement,
  families?: FamilyCache,
): AcknowledgedDuty[] {
  const version = provenanceOfOperation(ledger, ack.operationId);
  const sent = ledger.sentOperation(ack.operationId);
  const family: ReadonlySet<FileId> =
    version !== null
      ? familyIn(ledger, version, families)
      : new Set(sent?.file === null || sent?.file === undefined ? [] : [sent.file]);
  const hashes =
    ack.deviceVersionHash === null ? [ack.queuedHash] : [ack.queuedHash, ack.deviceVersionHash];
  return hashes.map((hash) => ({ hash, family, version }));
}

/**
 * Whether retention lawfully removed the bytes of this version (G6). The version must have been
 * acknowledged before the removal, every copy of the bytes must have been removable, the revision
 * that really held this version must be among them, and its hash and path must remain.
 */
export function retentionExempts(
  server: TrueServer,
  ledger: GhostLedger,
  version: VersionRef,
  hash: ContentHash,
): boolean {
  if (server.blobs.some((blob) => blob.contentHash === hash)) return false;
  const saved = ledger.identity.version(version.version);
  if (saved === null) return false;
  const realized = ledger.identity.realizedBy(version.version);
  const family = familyOfVersion(ledger, version);
  const acknowledgedBy = (at: number): boolean => heldByServer(ledger, version, saved.at, at);
  return ledger.log.retentionRemovals.some(
    (removal) =>
      removal.lawful &&
      removal.at > saved.at &&
      removal.contentHash === hash &&
      acknowledgedBy(removal.at) &&
      removal.revisions.some(
        (fact) =>
          realized.has(fact.revisionId) &&
          family.has(fact.file) &&
          server.revisions.some(
            (revision) =>
              revision.revisionId === fact.revisionId &&
              revision.contentHash === hash &&
              revision.path === fact.path,
          ),
      ),
  );
}

// The exemptions INV-7 and INV-10 share.

/** The file's path on this device now, or at a ledger time, as the ledger recorded it moving. */
export function currentPathOf(
  ledger: GhostLedger,
  version: UserSave,
  until = Number.POSITIVE_INFINITY,
): VaultPath | null {
  return ledger.identity.pathOf(version.logical, version.device, until);
}

/**
 * Whether `later` is the file `of`, or a file an unobserved move left of it (decisions E and F,
 * 2026-11-22, seed 638): a save there supersedes the moved file's versions on that device.
 */
function sameOrMovedFile(ledger: GhostLedger, later: LogicalFileId, of: LogicalFileId): boolean {
  return ledger.identity.sameOrMoveCopyOf(later, of);
}

/**
 * Whether `later` is a save made after `version`, on its device, in the version's own file: the
 * file itself or a file an unobserved move left of it (`sameOrMovedFile`), and not a local file
 * the user started where that file had been.
 *
 * After the user moves the version's file away from a path, a file started at that path holds none
 * of the version's bytes: they went with the moved file. The ledger may still make the started
 * file continue the logical file that left the path (decision F, same path), so a save in it is
 * in the same logical file, but it replaced nothing, and a move alone supersedes nothing (decision
 * E). Neither the save that started such a file nor a save over it counts (checker audit F1
 * finding 2 and B finding 4). The harness's own records decide: the version each save replaced,
 * back to the one that started the local file, and the user's moves.
 */
export function savedInFileOf(ledger: GhostLedger, version: UserSave, later: UserSave): boolean {
  if (later.at <= version.at) return false;
  if (!sameOrMovedFile(ledger, later.logical, version.logical)) return false;
  return !startedWhereFileMovedFrom(ledger, version, later);
}

/**
 * The local file `later` was saved in was started after `version` was saved, at a path the user
 * had moved the version's file away from in between.
 */
function startedWhereFileMovedFrom(
  ledger: GhostLedger,
  version: UserSave,
  later: UserSave,
): boolean {
  const { identity } = ledger;
  let started = identity.version(later.version);
  while (started !== null && started.replaces !== null) {
    started = identity.version(started.replaces);
  }
  if (started === null || started.at <= version.at) return false;
  const { at, path } = started;
  return ledger.log.moves.some(
    (move) =>
      move.device === version.device &&
      move.at > version.at &&
      move.at < at &&
      move.fromPath === path &&
      move.logical !== null &&
      sameOrMovedFile(ledger, move.logical, version.logical),
  );
}

/** The later save on this device that replaced this version in its file, if there is one. */
export function replacingSave(ledger: GhostLedger, version: UserSave): UserSave | null {
  return (
    ledger.versions(version.device).find((later) => savedInFileOf(ledger, version, later)) ?? null
  );
}

function sameFile(ledger: GhostLedger, a: LogicalFileId, b: LogicalFileId): boolean {
  return ledger.identity.canonical(a) === ledger.identity.canonical(b);
}

/**
 * Whether this delete deleted the version's file: the file itself, or, after the user moved that
 * file, the file an unobserved move left of it (decisions E and F, 2026-11-22, seeds 30 and 104),
 * as a save there replaces it (`sameOrMovedFile`). A delete before any such move is of another file
 * that a later move only folded in (decision F2). A delete of the local file a new server file
 * was started from is one too, where the ledger put a version in place of this one
 * (`removedStandIn`).
 *
 * Either way the delete must have removed the local file this version was saved in
 * (`removedLocalFileOf`): one logical file, or a file and the file an unobserved move left of it,
 * can stand at two paths on a device, and a delete of the other one supersedes nothing here.
 */
function deletesFileOf(ledger: GhostLedger, version: UserSave, action: UserDelete): boolean {
  if (action.logical === null) return false;
  if (!removedLocalFileOf(ledger, version, action)) return false;
  if (sameFile(ledger, action.logical, version.logical)) return true;
  if (!sameOrMovedFile(ledger, action.logical, version.logical)) return false;
  if (removedStandIn(ledger, version, action)) return true;
  return ledger.log.moves.some(
    (move) =>
      move.device === version.device &&
      move.at < action.at &&
      move.logical !== null &&
      sameFile(ledger, move.logical, version.logical),
  );
}

/**
 * Whether the version at the path this delete emptied, as the ledger recorded it, is `version` or
 * came after it in that local file: it replaced it write by write, stands for it where an
 * unobserved move left the file, or started the file again where the device had last seen it
 * (`continuedFrom`, `movedOntoFrom`). A logical file has two local files on a device once it
 * adopted a conflict copy and fetched the original again (FR-030), and so has a file the user
 * moved unobserved whose server file the device then fetched again at the old path; a delete of
 * one of them did not delete what the user saved in the other. A delete whose version the ledger
 * does not know is decided as before.
 */
function removedLocalFileOf(ledger: GhostLedger, version: UserSave, action: UserDelete): boolean {
  if (action.version === undefined || action.version === null) return true;
  const { identity } = ledger;
  const seen = new Set<VersionId>();
  const pending: VersionId[] = [action.version];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (current === version.version) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const replaced = identity.version(current)?.replaces ?? null;
    if (replaced !== null) pending.push(replaced);
    const continued = identity.continuedFrom(current)?.version ?? null;
    if (continued !== null) pending.push(continued);
    const movedOnto = identity.movedOntoFrom(current)?.version ?? null;
    if (movedOnto !== null) pending.push(movedOnto);
  }
  return false;
}

/**
 * The local file this version was saved in became another logical file when a create or an offer of
 * it was committed as a new server file: the ledger put a version of the same bytes in place of the
 * one it held (`standsFor`; seeds 3326, 3902, 4323 and 4606). The user's delete of that local file is
 * a delete of what this version was saved in. The version the delete emptied the path of must come,
 * write by write (`replaces`), from such a version of the deleted logical file that stands for one
 * of this version's logical file, and through it from this version.
 */
function removedStandIn(ledger: GhostLedger, version: UserSave, action: UserDelete): boolean {
  const { identity } = ledger;
  const { logical } = action;
  let current = action.version ?? null;
  let passed = false;
  while (current !== null && logical !== null && current !== version.version) {
    const here = identity.version(current);
    if (here === null) return false;
    const stands = identity.standsFor(current);
    const stood = stands === null ? null : identity.version(stands);
    if (
      stood !== null &&
      sameFile(ledger, here.logical, logical) &&
      sameFile(ledger, stood.logical, version.logical)
    ) {
      passed = true;
    }
    current = here.replaces;
  }
  return passed && current === version.version;
}

/** The user's explicit delete of this version's file on the same device, inside a time range. */
export function userDeleteBetween(
  ledger: GhostLedger,
  version: UserSave,
  after: number,
  before: number,
): UserDelete | null {
  return (
    ledger.log.deletes.find(
      (action) =>
        action.device === version.device &&
        action.at > after &&
        action.at < before &&
        deletesFileOf(ledger, version, action),
    ) ?? null
  );
}

/** Whether the user saved a later version of the same file, on the same device, derived from it. */
export function supersededByDerivedSave(
  ledger: GhostLedger,
  version: UserSave,
  before: number,
): boolean {
  return ledger
    .versions(version.device)
    .some(
      (save) =>
        save.at > version.at &&
        save.at < before &&
        save.derivedFromHash === version.contentHash &&
        save.contentHash !== version.contentHash &&
        sameOrMovedFile(ledger, save.logical, version.logical),
    );
}

/**
 * The server held no copy, the destroyed store held the only one, and the user had moved on. Bytes
 * the server holds only from an upload no revision used are no copy (`committedBefore`, seed 626).
 */
function destructionExempts(
  ledger: GhostLedger,
  version: UserSave,
  event: StoreDestroyed,
): boolean {
  if (event.device !== version.device || event.at <= version.at) return false;
  const hash = version.contentHash;
  if (event.serverDurableHashes.includes(hash) && familyCommitted(ledger, version, event.at))
    return false;
  if (!event.storeHashes.includes(hash)) return false;
  const path = currentPathOf(ledger, version, event.at);
  if (event.localFiles.some((file) => file.path === path && file.contentHash === hash)) {
    return false;
  }
  return (
    supersededByDerivedSave(ledger, version, event.at) ||
    userDeleteBetween(ledger, version, version.at, event.at) !== null ||
    savedOverUncommitted(ledger, version, event)
  );
}

/**
 * Whether a commit before `before` put this version's bytes on a revision of its own file's family.
 * The same bytes on another logical file's revision are no copy of this version (seed 896: a clone
 * saved them as a separate file), as for reading 1 (`serverCopyDischarges`).
 */
function familyCommitted(ledger: GhostLedger, version: UserSave, before: number): boolean {
  const family = familyOfVersion(ledger, version);
  return ledger.log.commits.some(
    (commit) =>
      commit.at < before &&
      commit.generation === ledger.generation &&
      commit.revisions.some(
        (revision) => revision.contentHash === version.contentHash && family.has(revision.file),
      ),
  );
}

/**
 * FR-042 (2026-11-22, seed 776): a lost store loses every version the server had not committed.
 * For such a version any later save of different bytes to the same file on the same device before
 * the loss supersedes it, derived from it or not. A save on another device never does (SP-338).
 */
function savedOverUncommitted(ledger: GhostLedger, version: UserSave, event: StoreDestroyed) {
  if (committedBefore(ledger, version.contentHash, event.at)) return false;
  return ledger
    .versions(version.device)
    .some(
      (save) =>
        save.at > version.at &&
        save.at < event.at &&
        save.contentHash !== version.contentHash &&
        sameOrMovedFile(ledger, save.logical, version.logical),
    );
}

/**
 * Reading 1: at a recorded `device-state-loss`, a superseded version the server durably holds is
 * discharged, provided it is still reachable at quiescence. The ledger's own commits must show the
 * server held it on this file, and the discharge exists only at this event.
 */
function serverCopyDischarges(
  state: TrueState,
  ledger: GhostLedger,
  version: UserSave,
  event: StoreDestroyed,
): boolean {
  if (event.device !== version.device || event.at <= version.at) return false;
  const hash = version.contentHash;
  if (!event.serverDurableHashes.includes(hash)) return false;
  const superseded =
    supersededByDerivedSave(ledger, version, event.at) ||
    userDeleteBetween(ledger, version, version.at, event.at) !== null;
  if (!superseded) return false;
  const family = familyOfVersion(ledger, version);
  const committed = ledger.log.commits.some(
    (commit) =>
      commit.at < event.at &&
      commit.generation === ledger.generation &&
      commit.revisions.some(
        (revision) => revision.contentHash === hash && family.has(revision.file),
      ),
  );
  if (!committed) return false;
  return !state.quiescent || familyReachabilityProblem(state.server, hash, family) === null;
}

/** Whether a `vault-read` at the double returned this very version inside a time range. */
function readReturned(
  ledger: GhostLedger,
  version: UserSave,
  before: number,
  after = version.at,
): boolean {
  const root = ledger.identity.dutyRoot(version.version);
  return ledger.log.vaultReads.some(
    (read) =>
      read.device === version.device &&
      read.version !== null &&
      read.at > after &&
      read.at < before &&
      ledger.identity.dutyRoot(read.version.version) === root,
  );
}

/**
 * When the user first moved on from this version on its device: a later save that replaced it, or
 * an explicit delete of its file. Both come from the workload's own record, so a file that merely
 * went missing never counts. Null while the version is still the file's latest.
 */
function supersededAt(ledger: GhostLedger, version: UserSave): number | null {
  const replacing = replacingSave(ledger, version);
  const deleted = userDeleteBetween(ledger, version, version.at, Number.POSITIVE_INFINITY);
  const times = [replacing?.at, deleted?.at].filter((at) => at !== undefined);
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * Reading 3: the duty for a superseded version begins when a `vault-read` at the double returned its
 * bytes. A version the user replaced with a later save, or superseded by explicitly deleting the
 * file on the same device, before any read returned it cannot be kept by any design.
 */
function supersededBeforeAnyRead(ledger: GhostLedger, version: UserSave): boolean {
  const superseded = supersededAt(ledger, version);
  return superseded !== null && !readReturned(ledger, version, superseded);
}

/**
 * Whether this crash discarded the version's recording: no queue item recorded it (the ledger's
 * `discardedVersions`) and the device had not moved on from it before the crash. A queue item the
 * device recorded for a later version of the same logical file, between the last read of this
 * version and the crash,
 * shows a running device that read this version and dropped it: no recording of it was under way
 * for the crash to discard, so the crash excuses nothing (INV-7: a running device that drops the
 * bytes with no crash keeps the duty).
 */
function crashDiscarded(
  ledger: GhostLedger,
  version: UserSave,
  crash: { readonly at: number; readonly discardedVersions: readonly VersionId[] },
): boolean {
  if (!crash.discardedVersions.includes(version.version)) return false;
  const root = ledger.identity.dutyRoot(version.version);
  // The device moved on from the bytes it last read of this version: a later recording after that
  // read. A recording made before the last read says nothing about the read in memory at the crash.
  const lastRead = ledger.log.vaultReads
    .filter(
      (read) =>
        read.device === version.device &&
        read.version !== null &&
        read.at > version.at &&
        read.at < crash.at &&
        ledger.identity.dutyRoot(read.version.version) === root,
    )
    .reduce((latest, read) => Math.max(latest, read.at), version.at);
  return !ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === version.device &&
      edit.at > lastRead &&
      edit.at < crash.at &&
      edit.version !== null &&
      ledger.identity.dutyRoot(edit.version.version) !== root &&
      (ledger.identity.version(edit.version.version)?.at ?? 0) > version.at &&
      sameOrMovedFile(ledger, edit.version.logical, version.logical),
  );
}

/**
 * A crash wipes out the device's in-memory read, so a read from before a crash creates no continuing
 * duty. The version is exempt when a crash discarded its recording before the bytes were durably
 * staged, and a later save on this device or the user's explicit delete of the file there
 * superseded it, before or after that crash, before any read after the crash returned it. A read
 * after the crash starts the duty again. Bytes durably staged keep their duty here;
 * `crashBeforeRecordingExempts` covers a staged version a later save replaced before the crash.
 */
function crashBeforeStagingExempts(ledger: GhostLedger, version: UserSave): boolean {
  const superseded = supersededAt(ledger, version);
  if (superseded === null) return false;
  const { device, contentHash: hash } = version;
  const root = ledger.identity.dutyRoot(version.version);
  return ledger.log.crashes.some((crash) => {
    if (crash.device !== device || crash.at <= version.at) return false;
    if (!crashDiscarded(ledger, version, crash)) return false;
    if (readReturned(ledger, version, superseded, crash.at)) return false;
    const settledAt = Math.max(crash.at, superseded);
    const staged = ledger.log.contentStaged.some(
      (record) =>
        record.device === device &&
        record.contentHash === hash &&
        record.at > version.at &&
        record.at < settledAt &&
        record.versions.some((held) => ledger.identity.dutyRoot(held.version) === root),
    );
    const recorded = ledger.log.editsRecorded.some(
      (edit) =>
        edit.device === device &&
        edit.version !== null &&
        ledger.identity.dutyRoot(edit.version.version) === root &&
        edit.at > version.at &&
        edit.at < settledAt,
    );
    return !staged && !recorded;
  });
}

/**
 * FR-042 (2026-11-22, seeds 635 and 104): a crash loses a version whose queue recording had not
 * committed, and the device need not keep a durable copy of it. Such a version owes nothing when
 * the user had already replaced it with a later save on that device before the crash, staged or
 * not: the later save carries the duty. A version whose recording committed before the crash, and
 * one no later save replaced before it, keep their duty.
 */
function crashBeforeRecordingExempts(ledger: GhostLedger, version: UserSave): boolean {
  const replacing = replacingSave(ledger, version);
  if (replacing === null) return false;
  return ledger.log.crashes.some(
    (crash) =>
      crash.device === version.device &&
      crash.at > replacing.at &&
      crashDiscarded(ledger, version, crash),
  );
}

/**
 * Whether the user's last action on this version's file on its device, inside a time range, left
 * other bytes there: a save of different bytes, or an explicit delete. A move alone keeps the bytes,
 * and a save of the same bytes puts them back, so neither counts.
 */
function overwrittenBetween(
  ledger: GhostLedger,
  version: UserSave,
  after: number,
  before: number,
): boolean {
  let last: { readonly at: number; readonly overwrites: boolean } | null = null;
  for (const save of ledger.versions(version.device)) {
    if (save.at <= after || save.at >= before) continue;
    if (!sameOrMovedFile(ledger, save.logical, version.logical)) continue;
    if (last === null || save.at > last.at) {
      last = { at: save.at, overwrites: save.contentHash !== version.contentHash };
    }
  }
  for (const action of ledger.log.deletes) {
    if (action.device !== version.device || action.at <= after || action.at >= before) continue;
    if (action.logical === null || !sameOrMovedFile(ledger, action.logical, version.logical))
      continue;
    if (last === null || action.at > last.at) last = { at: action.at, overwrites: true };
  }
  return last?.overwrites === true;
}

/**
 * Whether a commit of this generation put these bytes on a revision before a time. Bytes the server
 * holds only from an upload that no revision uses cannot be delivered to anyone, so they do not
 * count (decision E, 2026-11-22, seed 46).
 */
function committedBefore(ledger: GhostLedger, hash: ContentHash, before: number): boolean {
  return ledger.log.commits.some(
    (commit) =>
      commit.at < before &&
      commit.generation === ledger.generation &&
      commit.revisions.some((revision) => revision.contentHash === hash),
  );
}

/**
 * Whether a queue item of the device durably recorded this version at a time: an item recorded
 * before then, in a store no `device-state-loss` has destroyed since. A version a read returned
 * and no queue item records is held only in memory: in a recording still in progress, or in a
 * reconcile offer.
 */
function recordedBefore(ledger: GhostLedger, version: UserSave, before: number): boolean {
  const root = ledger.identity.dutyRoot(version.version);
  const destroyed = ledger.log.storesDestroyed.findLast(
    (event) => event.device === version.device && event.at < before,
  );
  const since = Math.max(version.at, destroyed?.at ?? 0);
  return ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === version.device &&
      edit.at > since &&
      edit.at < before &&
      edit.version !== null &&
      ledger.identity.dutyRoot(edit.version.version) === root,
  );
}

/**
 * The moments this device lost its copy of a version the server never committed (decisions E and
 * R): a crash discarded its recording; `device-state-loss` destroyed a store that held its bytes
 * while no commit had put them on a revision (content uploaded but used by no revision does not
 * count as committed); or an open reconcile began again while no queue item recorded the version,
 * because a reconcile offer is not a durable queue item.
 */
function lossesOf(ledger: GhostLedger, version: UserSave): number[] {
  const { device, contentHash: hash } = version;
  return [
    ...ledger.log.crashes
      .filter(
        (crash) =>
          crash.device === device &&
          crash.at > version.at &&
          crashDiscarded(ledger, version, crash),
      )
      .map((crash) => crash.at),
    ...ledger.log.storesDestroyed
      .filter(
        (event) =>
          event.device === device &&
          event.at > version.at &&
          event.storeHashes.includes(hash) &&
          !committedBefore(ledger, hash, event.at),
      )
      .map((event) => event.at),
    ...reconcileRestartsDiscarding(ledger, version),
  ];
}

/**
 * The restarts of an open reconcile that discarded this version: that reconcile had read it, so it
 * was held as an offer, and no queue item recorded it. A version read while no reconcile was open,
 * or in an earlier reconcile that finished, was not this reconcile's to discard.
 */
function reconcileRestartsDiscarding(ledger: GhostLedger, version: UserSave): number[] {
  const { device } = version;
  const root = ledger.identity.dutyRoot(version.version);
  const { reconcileStarts, reconcileFinishes, reconcileRestarts, vaultReads } = ledger.log;
  return reconcileRestarts
    .filter((restart) => {
      if (restart.device !== device || restart.at <= version.at) return false;
      if (recordedBefore(ledger, version, restart.at)) return false;
      const opened = reconcileStarts.filter((e) => e.device === device && e.at < restart.at).at(-1);
      if (opened === undefined) return false;
      const finished = reconcileFinishes.some(
        (e) => e.device === device && e.at > opened.at && e.at < restart.at,
      );
      if (finished) return false;
      return vaultReads.some(
        (read) =>
          read.device === device &&
          read.at > opened.at &&
          read.at > version.at &&
          read.at < restart.at &&
          read.version !== null &&
          ledger.identity.dutyRoot(read.version.version) === root,
      );
    })
    .map((restart) => restart.at);
}

/**
 * When the device first knew this version again after a time, or never: a read returned it, or the
 * device durably staged or queued bytes the ledger names as this version's.
 */
function nextKnownAfter(ledger: GhostLedger, version: UserSave, after: number): number {
  const { device } = version;
  const root = ledger.identity.dutyRoot(version.version);
  const mine = (held: VersionRef | null): boolean =>
    held !== null && ledger.identity.dutyRoot(held.version) === root;
  const times = [
    ledger.log.vaultReads.find((r) => r.device === device && r.at > after && mine(r.version))?.at,
    ledger.log.contentStaged.find(
      (r) => r.device === device && r.at > after && r.versions.some(mine),
    )?.at,
    ledger.log.editsRecorded.find((r) => r.device === device && r.at > after && mine(r.version))
      ?.at,
  ].filter((at) => at !== undefined);
  return times.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...times);
}

/**
 * Owner decision E of 2026-11-22, "the latest is enough", as decision R of 2026-11-23 extends it. A
 * version the server never committed is exempt when its device-side copy was lost (`lossesOf`) and
 * the user overwrote or deleted the file on that device before the device next read it, whether
 * the device was still down or had restarted. A loss wipes out what the device had read, so the
 * duty starts again only at the first read after the loss that returns the version (or a staging or
 * queue recording of it, which shows such a read); until then the device cannot know the bytes, and the duty passes to what it finds on disk when it does read.
 * Staged bytes no queue item names do not survive a crash, so staging alone does not keep the duty
 * here. A version a read returned after the loss, one the server committed, one whose file the
 * user left alone, and one a running device dropped for any other reason keep their duty.
 */
function lostBeforeNextReadExempts(ledger: GhostLedger, version: UserSave): boolean {
  if (ledger.identity.realizedBy(version.version).size > 0) return false;
  if (discardedAfterMovingOn(ledger, version)) return true;
  return lossesOf(ledger, version).some((lostAt) =>
    overwrittenBetween(ledger, version, lostAt, nextKnownAfter(ledger, version, lostAt)),
  );
}

/**
 * Decision R (2026-11-23; seeds 137, 737, 857 for a reconcile that began again, 345 and 550 for a
 * crash): the user had already replaced or explicitly deleted the file on that device when a crash
 * discarded the version's recording, or when an open reconcile that held it only as an offer began
 * again. No read can have returned the version since the user moved on, so it owes nothing, staged
 * or offered or not: the later content, or the delete, carries the duty. Decision S (seeds 384,
 * 506), a never-synced file the user deleted before a crash discarded its version, is one case of
 * this and is judged here. A file that merely went missing, and a version a queue item still
 * records, keep their duty.
 */
function discardedAfterMovingOn(ledger: GhostLedger, version: UserSave): boolean {
  const superseded = supersededAt(ledger, version);
  if (superseded === null) return false;
  const { device } = version;
  const crashed = ledger.log.crashes.some(
    (crash) =>
      crash.device === device && crash.at > superseded && crashDiscarded(ledger, version, crash),
  );
  return (
    crashed || reconcileRestartsDiscarding(ledger, version).some((lostAt) => lostAt > superseded)
  );
}

/**
 * FR-143, FR-044 (2026-11-22): a create the server refused for its path stays blocked, and when
 * the user then deletes that local file the device clears it. A version is exempt when its only
 * queue item was a create the server answered `path-rejected`, `path-collision` or
 * `not-representable` after the item was recorded, and the ledger records the user's explicit
 * delete of that file on that device after the save, a delete the device took in, with no later
 * save of the file in between. The delete may come before the refusal: a delete of a file whose
 * create is still queued waits for the create's outcome, and after a refusal it is cleared with
 * the create (FR-143, SP-381), so that content never needs to reach the server. A version the
 * server committed, one with another queue item, one the user edited before deleting, and one
 * dropped with no such delete keep their duty.
 */
function refusedCreateDeletedExempts(ledger: GhostLedger, version: UserSave): boolean {
  if (ledger.identity.realizedBy(version.version).size > 0) return false;
  const root = ledger.identity.dutyRoot(version.version);
  const items = ledger.log.editsRecorded.filter(
    (edit) =>
      edit.device === version.device &&
      edit.version !== null &&
      ledger.identity.dutyRoot(edit.version.version) === root,
  );
  const operationIds = new Set(items.map((edit) => edit.operationId));
  const [operationId] = operationIds;
  if (operationIds.size !== 1 || operationId === undefined) return false;
  if (ledger.sentOperation(operationId)?.kind !== "create") return false;
  const recordedAt = Math.max(...items.map((edit) => edit.at));
  const refusal = ledger.log.causes.find(
    (cause) =>
      cause.device === version.device &&
      (cause.kind === "path-outcome" || cause.kind === "not-representable") &&
      cause.operationId === operationId &&
      cause.at > recordedAt,
  );
  if (refusal === undefined) return false;
  const deleted = userDeleteBetween(ledger, version, version.at, Number.POSITIVE_INFINITY);
  if (deleted === null || ledger.isUnobserved(deleted)) return false;
  const replacing = replacingSave(ledger, version);
  return replacing === null || replacing.at > deleted.at;
}

function becameConflictCopy(ledger: GhostLedger, version: UserSave): boolean {
  return [...ledger.identity.realizedBy(version.version)].some((revisionId) => {
    const revision = ledger.revision(revisionId);
    return revision !== null && ledger.identity.isConflictCopyFile(revision.file);
  });
}

/**
 * The one predicate behind every INV-7 exemption for a lost version and INV-10's matching exemption
 * (Reading 4). A version that became a conflict copy is never exempt.
 */
/**
 * FR-045, FR-066 (user-choices seed 459): all the device did with the version is a cold-start offer of its local
 * file, never committed and never answered with an outcome. The user then took the file away from there, by a
 * delete or a move, and in the same reconcile excluded the folder: the device sends no more of an offer
 * there whose file is gone (also user-choices seeds 891 and 1336). Or the user saved over it.
 */
function offerDroppedUnderRule(ledger: GhostLedger, version: UserSave): boolean {
  const { device, contentHash } = version;
  const { identity, log } = ledger;
  const offers = log.sent.filter((s) => s.device === device && s.contentHash === contentHash);
  const offer = offers.at(-1);
  if (offer === undefined) return false;
  // A queue item made of it before the harness destroyed the device's store went with that store (seed
  // 2606): what the device did with the version after that is what counts.
  const lostStore = (at: number): boolean =>
    log.storesDestroyed.some((e) => e.device === device && e.at > at && e.at < offer.at);
  if (
    log.editsRecorded.some(
      (e) => e.device === device && e.contentHash === contentHash && !lostStore(e.at),
    )
  ) {
    return false;
  }
  // Seed 4058: the offer may stand where the user's own move took the file before it was offered.
  const followed = offeredWhereMoved(ledger, version, offer);
  const path = followed === null ? version.path : (offer.path ?? version.path);
  const offered = followed ?? version.version;
  // Seed 5076: so did a send of that lost queue item, which the checks below find never committed and
  // never answered with an outcome.
  const counted = offers.filter((s) => s.kind === "reconcile-offer" || !lostStore(s.at));
  if (
    counted.some((s) => s.kind !== "reconcile-offer" || s.fromQueuedOperation || s.path !== path)
  ) {
    return false;
  }
  const ids = new Set(offers.map((s) => s.operationId));
  if (log.commits.some((c) => ids.has(c.operationId))) return false;
  if (log.acknowledgements.some((a) => ids.has(a.operationId))) return false;
  // The file, or one a move the device never took in left of it (user-choices seed 628), left the path.
  const left = [
    ...log.deletes.filter((d) => d.path === path),
    ...log.moves.filter((m) => m.fromPath === path),
  ].some(
    (act) =>
      act.device === device &&
      act.at > offer.at &&
      act.logical !== null &&
      identity.sameOrMoveCopyOf(act.logical, version.logical),
  );
  const rule = log.causes.find(
    (cause) =>
      cause.kind === "selective-sync" &&
      cause.device === device &&
      pathRuleCovers(cause.pathRule, path) &&
      ledger.reconcileOpenThrough(device, offer.at, cause.at) &&
      cause.at > offer.at,
  );
  if (rule === undefined) return false;
  const over = log.saves.filter(
    (s) =>
      s.device === device &&
      s.path === path &&
      s.at > offer.at &&
      identity.savedAfter(s.version, offered),
  );
  // What fixes the version as an intermediate one for good: the first save over it replaced exactly the
  // offered bytes there, and no rule of the device over the path had ended since the offer.
  const first = over[0];
  const replaced =
    first !== undefined &&
    first.priorLocalHash === contentHash &&
    !ledger.exclusionEndedIn(device, path, offer.at, first.at);
  // Seed 4058: a version offered where a move took it is given up only as such an intermediate version,
  // and one the device had read there before it offered it.
  if (followed !== null) {
    const read = log.vaultReads.some(
      (r) =>
        r.device === device && r.path === path && r.contentHash === contentHash && r.at < offer.at,
    );
    if (!replaced || !read) return false;
  }
  if (left) return true;
  // Owner ruling (user-choices seeds 372, 1): also where the user saved over it there. An offer held
  // back goes on when the folder is included again in that reconcile, so the rule stood through it.
  const finish = log.reconcileFinishes.find((e) => e.device === device && e.at > rule.at);
  if (finish === undefined || ledger.exclusionLapsedIn(device, path, offer.at, finish.at))
    return false;
  if (over.some((s) => s.at < finish.at)) return true;
  // Orchestrator decision of 2026-12-02 (seed 2606): also where the user saved over it only after that
  // reconcile, with the rule still standing: nothing is sent from the folder under the rule, so the file
  // held the offered bytes untouched until the user replaced exactly them there. Only that intermediate
  // version is given up; the save that replaced it is owed by INV-7 as any other. A save over other
  // bytes, or one made once the rule had ended, exempts nothing.
  return replaced;
}

/**
 * Seed 4058: the version of the user's file that a cold-start offer carried from another path than the
 * one it was saved at, when the user's own move on that device took the file there before the offer.
 * The move the device never took in left a file of its own where it ended (`unobservedMove`), and the
 * offer names the version that file took over from this one. Null for an offer at the version's own
 * path, for one at a path no such move led to, and for one that carried another version.
 */
function offeredWhereMoved(
  ledger: GhostLedger,
  version: UserSave,
  offer: SentOperation,
): VersionId | null {
  const { identity, log } = ledger;
  const to = offer.path;
  if (to === null || to === version.path || offer.provenance === null) return null;
  if (identity.movedVersionOf(offer.provenance.version) !== version.version) return null;
  const moved = log.moves.some(
    (m) =>
      m.device === version.device &&
      m.fromPath === version.path &&
      m.toPath === to &&
      m.at > version.at &&
      m.at < offer.at &&
      m.logical !== null &&
      identity.canonical(m.logical) === identity.canonical(version.logical),
  );
  return moved ? offer.provenance.version : null;
}

export function versionLossExempt(
  state: TrueState,
  ledger: GhostLedger,
  version: UserSave,
): boolean {
  if (becameConflictCopy(ledger, version)) return false;
  return (
    supersededBeforeAnyRead(ledger, version) ||
    ledger.log.storesDestroyed.some(
      (event) =>
        destructionExempts(ledger, version, event) ||
        serverCopyDischarges(state, ledger, version, event),
    ) ||
    crashBeforeStagingExempts(ledger, version) ||
    crashBeforeRecordingExempts(ledger, version) ||
    refusedCreateDeletedExempts(ledger, version) ||
    offerDroppedUnderRule(ledger, version) ||
    lostBeforeNextReadExempts(ledger, version)
  );
}

/** The user save behind a version reference, or null for a seeded or applied version. */
export function userSaveOf(ledger: GhostLedger, version: VersionRef): UserSave | null {
  return saveOf(ledger, version.version);
}

export type HeldRemovalJustification =
  | {
      readonly ok: true;
      readonly choice: RemoveLocalCopyChoice;
      readonly confirmation: HeldConfirmation;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Decides whether a removal is a confirmed `remove-local-copy` (FR-134, FR-138). Each condition is
 * read from the ledger or the double's own log. `used` holds the choices already spent, because one
 * choice removes one file once.
 */
export function justifyHeldRemoval(
  ledger: GhostLedger,
  device: DeviceId,
  removal: LocalRemoval,
  used: Set<RemoveLocalCopyChoice>,
): HeldRemovalJustification {
  const choices = ledger.log.removeChoices.filter(
    (choice) =>
      choice.device === device &&
      choice.path === removal.path &&
      choice.at < removal.at &&
      !used.has(choice),
  );
  if (choices.length === 0) {
    return { ok: false, reason: "the ledger records no remove-local-copy choice before it" };
  }
  const matching = choices.filter((choice) => choice.contentHash === removal.contentHash);
  if (matching.length === 0) {
    return { ok: false, reason: "the file no longer held the hash the user chose to remove" };
  }
  const epoch = ledger.epochAt(removal.at);
  let reason = "the ledger records no held-local outcome for that content";
  for (const choice of matching) {
    const held = ledger.log.causes.some(
      (cause) =>
        cause.kind === "held-local" &&
        cause.device === device &&
        cause.path === choice.path &&
        cause.contentHash === choice.contentHash &&
        cause.at < choice.at &&
        cause.epoch === ledger.epochAt(choice.at),
    );
    if (!held) continue;
    reason = "the server gave no confirmation of that hash after the choice";
    const confirmations = ledger.log.confirmations.filter(
      (c) =>
        c.device === device &&
        c.contentHash === choice.contentHash &&
        c.answer === "held" &&
        c.at > choice.at &&
        c.at < removal.at,
    );
    const confirmation = confirmations.find((c) => c.epoch === epoch);
    if (confirmation !== undefined) {
      used.add(choice);
      return { ok: true, choice, confirmation };
    }
    if (confirmations.length > 0) reason = "the server's confirmation is not in the current epoch";
  }
  return { ok: false, reason };
}

/** A device's removals in the order they happened. */
export function removalsInOrder(device: TrueDevice): LocalRemoval[] {
  return [...device.removals].sort((a, b) => a.at - b.at);
}

/** Where one delete revision came from, according to the ledger alone. */
export interface DeleteTrace {
  readonly commit: CommitRecord;
  readonly revision: CommittedRevision;
  /** Why no explicit delete explains this revision, or null when one does. */
  readonly failure: string | null;
  readonly namedBase: RevisionId | null;
  /** The revision the simulated owner observed, for a server-origin delete or an owner Accept. */
  readonly observedRevision: RevisionId | null;
  readonly serverOrigin: boolean;
}

interface TraceSpend {
  readonly deletes: Set<UserDelete>;
  readonly moves: Set<UserMove>;
  readonly serverOrigin: Set<ServerOriginDelete>;
}

/**
 * The issued delete a committed server-origin delete answers, of those not yet paired with a commit.
 * An issued action commits at most once, and one the server never took in (it was down, or crashed
 * before the commit) commits nothing, so several can wait for one commit (seed 705: two API deletes
 * lost to server crashes, then a third that committed). INV-12 asks that the commit name the
 * revision the owner observed when issuing the action, so the action that committed is the one
 * whose observation the commit names. When none observed that revision the earliest stands, and the
 * commit is reported against it. A delete naming a stale base an earlier issued action observed is
 * still caught by INV-12's other clause when an acknowledged edit lies in between.
 */
function issuedDelete(
  issued: readonly ServerOriginDelete[],
  namedBase: RevisionId | null,
): ServerOriginDelete | undefined {
  return issued.find((action) => action.observedRevision === namedBase) ?? issued[0];
}

/**
 * True when this delete revision is the owner's Accept of a delete the server held for a web or API
 * change: the commit carries the operation ID of a `delete-held` decision no device sent, for this
 * file. A DeleteHold records the held delete's file, base, operation and device only (data-model
 * 2.12), so the server cannot tell a held web delete from a held API delete and writes the accepted
 * revision's origin as `web` for both (seeds 399 and 949). Such a revision traces to the web or API
 * delete of this file the workload issued, whichever origin it named (INV-3).
 */
function heldServerDelete(
  ledger: GhostLedger,
  commit: CommitRecord,
  revision: CommittedRevision,
): boolean {
  return ledger.log.decisions.some(
    (d) =>
      d.outcome === "delete-held" &&
      d.device === null &&
      d.operationId === commit.operationId &&
      d.file === revision.file &&
      d.at < commit.at,
  );
}

function traceServerOrigin(
  ledger: GhostLedger,
  commit: CommitRecord,
  revision: CommittedRevision,
  spend: TraceSpend,
): DeleteTrace {
  const namedBase = ledger.decisionFor(commit.operationId)?.base ?? null;
  const waiting = (action: ServerOriginDelete): boolean =>
    action.file === revision.file && action.at < commit.at && !spend.serverOrigin.has(action);
  const sameOrigin = ledger.log.serverOriginDeletes.filter(
    (action) => waiting(action) && action.origin === revision.origin,
  );
  const issued =
    sameOrigin.length > 0 || !heldServerDelete(ledger, commit, revision)
      ? sameOrigin
      : ledger.log.serverOriginDeletes.filter(waiting);
  const intent = issuedDelete(issued, namedBase);
  if (intent === undefined) {
    return {
      commit,
      revision,
      failure: `no ${revision.origin} delete of this file was issued by the workload`,
      namedBase,
      observedRevision: null,
      serverOrigin: true,
    };
  }
  spend.serverOrigin.add(intent);
  return {
    commit,
    revision,
    failure: null,
    namedBase,
    observedRevision: intent.observedRevision,
    serverOrigin: true,
  };
}

function traceDeviceOperation(
  ledger: GhostLedger,
  commit: CommitRecord,
  revision: CommittedRevision,
  spend: TraceSpend,
): DeleteTrace {
  const unexplained = (failure: string, namedBase: RevisionId | null = null): DeleteTrace => ({
    commit,
    revision,
    failure,
    namedBase,
    observedRevision: null,
    serverOrigin: false,
  });

  let operationId = commit.operationId;
  const accept = ledger.log.ownerAccepts.find((a) => a.operationId === commit.operationId);
  const accepted = ledger.log.ownerActions.find(
    (action) =>
      action.action === "accept-hold" &&
      action.at < commit.at &&
      ledger.log.decisions.some(
        (d) =>
          d.outcome === "delete-held" && d.holdId === action.target && d.file === revision.file,
      ),
  );
  if (
    accept === undefined &&
    accepted !== undefined &&
    ledger.sentOperation(operationId) === null
  ) {
    const held = ledger.log.decisions.find(
      (d) => d.outcome === "delete-held" && d.holdId === accepted.target,
    );
    if (held !== undefined) operationId = held.operationId;
  }
  if (accept !== undefined) {
    const held = ledger.log.decisions.find(
      (d) => d.outcome === "delete-held" && d.holdId === accept.holdId,
    );
    if (held === undefined) return unexplained("the owner accepted a hold no delete was held for");
    operationId = held.operationId;
  }

  const sent = ledger.sentOperation(operationId);
  if (sent === null) return unexplained("no device sent an operation that explains it");

  const logical = ledger.identity.linkOf(revision.file);
  const concerns = (action: { readonly logical: LogicalFileId | null }): boolean =>
    logical !== null &&
    action.logical !== null &&
    ledger.identity.canonical(action.logical) === logical;

  if (sent.kind === "delete") {
    const inheritedFrom = ledger.inheritedDeleteFrom(sent.device, logical, sent.at);
    const asks = ledger.log.deletes.filter(
      (d) =>
        d.device === sent.device &&
        d.at < sent.at &&
        !spend.deletes.has(d) &&
        // Decision AS: a delete followed to the new server file its local file started.
        (concerns(d) || concerns({ logical: ledger.deleteFollowedAs(d) })) &&
        !askFollowsCopy(ledger, d, sent.at) &&
        // FR-030: the user's removal of an adopted conflict copy asks for the copy's file alone.
        !ledger.removedOtherAdoptedCopy(d, revision.file),
    );
    // Decision AS: a delete followed to another server file is left for that file's own delete.
    const own = asks.filter((d) => logical === null || !ledger.deleteFollowedElsewhere(d, logical));
    const action =
      // Owner decision G with G9 (seed 2910): a delete that comes to follow a conflict copy acknowledged
      // only after this operation was sent is left for the copy's delete while another ask fits here.
      own.find((d) => !askFollowsCopy(ledger, d, Number.POSITIVE_INFINITY)) ??
      own[0] ??
      asks[0] ??
      // Decision AP: a delete the clone inherited stands for the user's delete on the source.
      (inheritedFrom === null
        ? undefined
        : ledger.log.deletes.find(
            (d) =>
              d.device === inheritedFrom.source &&
              d.at < inheritedFrom.at &&
              !spend.deletes.has(d) &&
              (concerns(d) || concerns({ logical: ledger.deleteFollowedAs(d) })) &&
              !ledger.removedOtherAdoptedCopy(d, revision.file),
          ));
    const movedOut = ledger.log.moves.find(
      (m) =>
        m.device === sent.device &&
        m.at < sent.at &&
        m.leavesSyncedSet &&
        !spend.moves.has(m) &&
        concerns(m) &&
        !askFollowsCopy(ledger, m, sent.at) &&
        !ledger.removedOtherAdoptedCopy(m, revision.file),
    );
    const followed =
      action !== undefined || movedOut !== undefined
        ? undefined
        : copyDeleteAsk(ledger, sent, spend);
    if (action !== undefined) {
      spend.deletes.add(action);
    } else if (movedOut !== undefined) {
      spend.moves.add(movedOut);
    } else if (followed !== undefined) {
      if ("fromPath" in followed) spend.moves.add(followed);
      else spend.deletes.add(followed);
    } else {
      return unexplained(`device ${sent.device} sent a delete the user never asked for`, sent.base);
    }
  } else if (sent.kind === "move") {
    const action = ledger.log.moves.find(
      (m) =>
        m.device === sent.device &&
        m.at < sent.at &&
        m.leavesSyncedSet &&
        !spend.moves.has(m) &&
        concerns(m),
    );
    if (action === undefined) {
      return unexplained(
        "a move became a delete, but the user made no move out of the synced set",
        sent.base,
      );
    }
    spend.moves.add(action);
  } else {
    return unexplained(`a ${sent.kind} operation cannot produce a delete`, sent.base);
  }

  return {
    commit,
    revision,
    failure: null,
    namedBase: sent.base,
    observedRevision: accept?.observedRevision ?? null,
    serverOrigin: false,
  };
}

/** Owner decision G: a user delete queued behind a conflict copy is the copy's, not its original's. */
function askFollowsCopy(ledger: GhostLedger, ask: UserDelete | UserMove, sentAt: number): boolean {
  if (ask.logical === null) return false;
  return ledger.identity.deleteAskFollowsCopy(ask.device, ask.logical, ask.at, sentAt);
}

/**
 * FR-030 (2026-11-22, owner decision G): the user delete, or move out of the synced set, that a
 * delete of conflict copy file G follows. G must be this device's acknowledged copy of a version of
 * logical file L, and the user's delete of L on this device must have been recorded after that
 * version and before the copy's acknowledgement, so it was queued behind the copied operation. A
 * delete the device never took in asks for nothing (owner decision F). Undefined when none does.
 */
export function copyDeleteAsk(
  ledger: GhostLedger,
  sent: {
    readonly device: DeviceId;
    readonly file: FileId | null;
    readonly at: number;
    readonly operationId?: OperationId;
  },
  spend: { readonly deletes: Set<UserDelete>; readonly moves: Set<UserMove> } | null = null,
): UserDelete | UserMove | undefined {
  const { identity } = ledger;
  if (sent.file === null) return undefined;
  const file = sent.file;
  // Decisions AP and G (seed 1016): a delete item the clone's source had retargeted to the copy.
  const inherited =
    sent.operationId === undefined
      ? null
      : ledger.inheritedFileDeleteFrom(sent.device, sent.operationId, file, sent.at);
  if (inherited !== null) {
    const source = { device: inherited.source, file, at: inherited.at };
    const ask =
      queuedBehindCopyAsk(ledger, source, spend) ??
      // FR-030 (seed 3626): the source's user deleted the copy the source had adopted.
      ledger.adoptedCopyDelete(source.device, file, source.at, (a) => unspent(a, spend));
    if (ask !== undefined) return ask;
  }
  // Decisions AP and G (seed 3036): a delete copied behind a create that ended as this copy.
  const created =
    sent.operationId === undefined
      ? null
      : identity.inheritedCreateCopy(sent.device, sent.operationId, file, sent.at);
  if (created !== null) {
    const ask = ledger.log.deletes.find(
      (d) =>
        d.device === created.source &&
        d.at < created.at &&
        unspent(d, spend) &&
        d.logical !== null &&
        identity.canonical(d.logical) === identity.canonical(created.logical) &&
        !ledger.isUnobserved(d) &&
        created.behind(d.at),
    );
    if (ask !== undefined) return ask;
  }
  const copied = identity.copiedTo(sent.device, file, sent.at).length > 0;
  // FR-030 (seed 578): once the copy is acknowledged, the user's delete of the adopted copy, also of
  // the copy a cold-start offer became and the device adopted (FR-073; seed 1029).
  return (
    (copied
      ? queuedBehindCopyAsk(ledger, { device: sent.device, file, at: sent.at }, spend)
      : undefined) ??
    ledger.adoptedCopyDelete(sent.device, file, sent.at, (ask) => unspent(ask, spend))
  );
}

/** Whether no delete traced before used this user action up. */
function unspent(
  ask: UserDelete | UserMove,
  spend: { readonly deletes: Set<UserDelete>; readonly moves: Set<UserMove> } | null,
): boolean {
  return spend === null || ("fromPath" in ask ? !spend.moves.has(ask) : !spend.deletes.has(ask));
}

/** The user delete or move out that was queued behind the copied operation (owner decision G). */
function queuedBehindCopyAsk(
  ledger: GhostLedger,
  sent: { readonly device: DeviceId; readonly file: FileId; readonly at: number },
  spend: { readonly deletes: Set<UserDelete>; readonly moves: Set<UserMove> } | null,
): UserDelete | UserMove | undefined {
  const { identity } = ledger;
  const copied = identity.copiedTo(sent.device, sent.file, sent.at);
  const asks: (UserDelete | UserMove)[] = [
    ...ledger.log.deletes.filter((d) => spend === null || !spend.deletes.has(d)),
    ...ledger.log.moves.filter((m) => m.leavesSyncedSet && (spend === null || !spend.moves.has(m))),
  ];
  return asks.find(
    (ask) =>
      ask.device === sent.device &&
      ask.at < sent.at &&
      ask.logical !== null &&
      !ledger.isUnobserved(ask) &&
      copied.some(
        (version) =>
          identity.copyAskConcerns(
            sent.device,
            sent.file,
            version,
            ask.logical as LogicalFileId,
            ask.at,
          ) && identity.queuedBehindCopy(sent.device, sent.file, version, ask.at),
      ),
  );
}

/**
 * Traces every committed delete revision, in commit order. Each user action explains one delete
 * revision only, so a machine cannot reuse an old delete to justify a new one.
 */
export function traceDeletes(ledger: GhostLedger, memo: Memo = NO_MEMO): DeleteTrace[] {
  const spend: TraceSpend = { deletes: new Set(), moves: new Set(), serverOrigin: new Set() };
  const traces: DeleteTrace[] = [];
  const { commits } = ledger.log;
  // Only a delete revision is traced, so the commits that hold none are passed over.
  const holding = memo.fold(
    "delete-commits",
    commits,
    [],
    (): CommitRecord[] => [],
    (found, commit) => {
      if (commit.revisions.some((revision) => revision.state === "deleted")) found.push(commit);
    },
  );
  for (const commit of holding) {
    for (const revision of commit.revisions) {
      if (revision.state !== "deleted") continue;
      traces.push(
        revision.origin === "web" || revision.origin === "api"
          ? traceServerOrigin(ledger, commit, revision, spend)
          : traceDeviceOperation(ledger, commit, revision, spend),
      );
    }
  }
  return traces;
}

function canonical(value: PlainValue): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${(value as readonly PlainValue[]).map(canonical).join(",")}]`;
  const record = value as { readonly [key: string]: PlainValue };
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key] as PlainValue)}`).join(",")}}`;
}

/** Null when two plain values are equal, otherwise the path of the first difference. */
export function firstDifference(a: PlainValue, b: PlainValue, path = "$"): string | null {
  if (canonical(a) === canonical(b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    const left = a as readonly PlainValue[];
    const right = b as readonly PlainValue[];
    const shared = Math.min(left.length, right.length);
    for (let i = 0; i < shared; i += 1) {
      const inner = firstDifference(left[i] as PlainValue, right[i] as PlainValue, `${path}[${i}]`);
      if (inner !== null) return inner;
    }
    return `${path}.length`;
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      if (!(key in a) || !(key in b)) return `${path}.${key}`;
      const inner = firstDifference(a[key] as PlainValue, b[key] as PlainValue, `${path}.${key}`);
      if (inner !== null) return inner;
    }
  }
  return path;
}

function isRecord(value: PlainValue): value is { readonly [key: string]: PlainValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
