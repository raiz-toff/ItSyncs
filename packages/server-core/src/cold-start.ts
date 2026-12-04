/**
 * Cold-start begin and manifest serving (machine-interface section 4.4, FR-060, FR-062, FR-075,
 * FR-117, FR-120, FR-121).
 *
 * **Begin.** A begin that passes Table R issues a new lineage. One commit records the new lineage,
 * marks the device's previous lineage `superseded`, clears its last counter, request digest and
 * declared cursor, sets `reconcileOpen`, and records the cold-start ID with the lineage it was
 * answered with (data-model section 6, "Issue lineage"). Then `bind-lineage`, then `send`, so the
 * lineage is durable and bound before any response carries it. A begin that repeats a known
 * cold-start ID is answered from its record: `bind-lineage` again, which is harmless, then the same
 * lineage, with nothing committed (SP-125). A begin naming no lineage that replaces an active one
 * alerts the owner and names the device. A first begin on a newly paired device replaces nothing,
 * so it raises no alert (FR-117).
 *
 * **Manifest.** Every page of one manifest describes the files live at one snapshot position. The
 * first page takes the head as its snapshot, and the page token the device receives names that
 * position, so every later page is read at it, however many commits land between pages. A page
 * the store reports at any other position, or a snapshot the store can no longer serve, is
 * answered `snapshot-expired`, and the device keeps every local file and begins again (FR-121).
 *
 * **Offers.** Each offer is decided with Table K in the operation pipeline's steps, so a repeated
 * operation ID is answered from its record, missing content is asked for, and copy paths are read
 * the same way (`decideOfferOp`, FR-067, FR-069, FR-073). The answer is one `OfferResponse`.
 *
 * Transfers during a reconcile are decided by Table R and `transfer.ts` (FR-095).
 */
import {
  type ColdStartBeginRequest,
  type ColdStartBeginResponse,
  type ContentHash,
  type DeviceId,
  type EpochId,
  type HistoryCheck,
  isHistoryCheck,
  isSeq,
  type LineageId,
  lineageIdFromBytes,
  type ManifestPage,
  type ManifestRequest,
  type ManifestSnapshotExpired,
  type OfferRequest,
  type ReconcileOffer,
  type Seq,
  type VaultId,
} from "@obsidockd/protocol";
import type { LiveContent } from "./decide/create.js";
import { decideOffer } from "./decide/offer.js";
import type { PlannedServerEffect } from "./effects.js";
import { type Audience, signLineage } from "./journal/positions.js";
import { newFileId } from "./journal/revisions.js";
import {
  conflictCopyDraft,
  type DecideContext,
  type Next,
  type PushJob,
  type Session as PushSession,
  recordOnly,
  revisionIn,
  revisionInput,
  sizeOf,
  startPush,
  withCopyPath,
  write,
} from "./operation-pipeline.js";
import {
  type Addressee,
  type Advance,
  alertEffect,
  finished,
  position,
  type StepContext,
  sendEffect,
  stamp,
} from "./pipeline.js";
import type {
  ColdStartRecord,
  DeviceRecord,
  File,
  LineageRecord,
  ManifestFacts,
  ManifestQuery,
  OpFacts,
} from "./ports/index.js";

// Begin.

/** What one begin issues, decided before its commit and answered after it. */
export interface IssuedLineage {
  readonly lineage: LineageRecord;
  readonly coldStart: ColdStartRecord;
  /** The superseded record of the lineage this begin replaced, if it had one. */
  readonly superseded: LineageRecord | null;
  /** A begin naming no lineage replaced an active one (FR-117). */
  readonly replacedUnnamed: boolean;
}

export interface BeginFacts {
  readonly device: DeviceId;
  readonly vault: VaultId;
  readonly epoch: EpochId;
  /** The device record before this begin. */
  readonly before: DeviceRecord;
  /** The lineage records the facts read, so the previous lineage's record can be superseded. */
  readonly lineageRecords: readonly LineageRecord[];
  /** Check 4a found the named lineage unauthentic after a secret replacement, so it names none. */
  readonly namesNoLineage: boolean;
}

/** The lineage a begin names: its prior lineage, else its nonce lineage (Table R check 6). */
export function namedLineage(
  request: ColdStartBeginRequest,
  namesNoLineage: boolean,
): LineageId | null {
  if (namesNoLineage) return null;
  return (request.priorLineage ?? request.nonce.lineage)?.lineage ?? null;
}

/**
 * The previous lineage whose record must be read before the begin can supersede it, or null when
 * the facts already hold it or the device has none.
 */
export function lineageToRead(facts: BeginFacts): LineageId | null {
  const previous = facts.before.currentLineage;
  if (previous === null) return null;
  return facts.lineageRecords.some((r) => r.lineage === previous) ? null : previous;
}

/** Decides what a begin issues (FR-062, FR-117). The lineage ID is 16 random bytes. */
export function issueLineage(
  request: ColdStartBeginRequest,
  facts: BeginFacts,
  ctx: StepContext,
): IssuedLineage {
  const lineage: LineageRecord = {
    lineage: lineageIdFromBytes(ctx.random(16)),
    deviceId: facts.device,
    epoch: facts.epoch,
    status: "current",
  };
  const previous = facts.before.currentLineage;
  const record =
    previous === null ? undefined : facts.lineageRecords.find((r) => r.lineage === previous);
  return {
    lineage,
    coldStart: {
      deviceId: facts.device,
      coldStartId: request.coldStartId,
      lineage: lineage.lineage,
      epoch: facts.epoch,
    },
    superseded: record === undefined ? null : { ...record, status: "superseded" },
    replacedUnnamed: previous !== null && namedLineage(request, facts.namesNoLineage) === null,
  };
}

/**
 * The device record a begin commits: the new lineage, no last counter, request digest or declared
 * cursor, and the reconcile open until the first accepted pull (FR-062, FR-120).
 */
export function begunDevice(
  before: DeviceRecord,
  issued: IssuedLineage,
  request: ColdStartBeginRequest,
  ctx: StepContext,
): DeviceRecord {
  return {
    ...before,
    currentLineage: issued.lineage.lineage,
    lastCounter: null,
    lastRequestDigest: null,
    lastDeclaredCursor: null,
    reconcileOpen: true,
    report: request.report,
    lastContactAt: ctx.nowMs,
  };
}

/** The lineage records the begin's commit writes: the new one, and the one it superseded. */
export function issuedRecords(issued: IssuedLineage): LineageRecord[] {
  return issued.superseded === null ? [issued.lineage] : [issued.lineage, issued.superseded];
}

/** The answer to a begin after its commit: `bind-lineage`, any FR-117 alert, then `send`. */
export function begunPlan(
  to: Addressee,
  audience: Audience,
  epoch: EpochId,
  issued: IssuedLineage,
  ctx: StepContext,
): PlannedServerEffect[] {
  const plan = answerBegin(to, audience, epoch, issued.coldStart, ctx);
  if (!issued.replacedUnnamed) return plan;
  const [bind, send] = plan as [PlannedServerEffect, PlannedServerEffect];
  return [
    bind,
    alertEffect({ kind: "lineage-replaced", vault: audience.vault, device: audience.device }),
    send,
  ];
}

/** A repeated begin is answered from its record, with nothing committed (FR-062, SP-125). */
export function repeatPlan(
  to: Addressee,
  audience: Audience,
  epoch: EpochId,
  record: ColdStartRecord,
  ctx: StepContext,
): PlannedServerEffect[] {
  return answerBegin(to, audience, epoch, record, ctx);
}

function answerBegin(
  to: Addressee,
  audience: Audience,
  epoch: EpochId,
  record: ColdStartRecord,
  ctx: StepContext,
): PlannedServerEffect[] {
  const port = ctx.config.cryptoPort;
  const response: ColdStartBeginResponse = {
    ...stamp(port, to, epoch, true),
    kind: "cold-start-begun",
    // The lineage is bound to the epoch it was issued under (FR-010).
    lineage: signLineage(port, audience, record.lineage, record.epoch),
  };
  return [
    { kind: "bind-lineage", device: audience.device, lineage: record.lineage },
    sendEffect(to.connection, response),
  ];
}

// Manifest.

export interface ManifestSession {
  readonly to: Addressee;
  readonly audience: Audience;
  readonly epoch: EpochId;
}

export interface ManifestJob {
  readonly session: ManifestSession;
  /** The snapshot the device's page token names, or null on the first page. */
  readonly snapshot: { readonly seq: Seq; readonly check: HistoryCheck } | null;
}

/**
 * The page token the device receives: the snapshot's sequence and history check, then the store's
 * own token. The device treats it as opaque.
 */
export function manifestToken(snapshot: { seq: Seq; check: HistoryCheck }, inner: string): string {
  return `${snapshot.seq}.${snapshot.check}.${inner}`;
}

/** Reads a page token, or returns null for one this server did not issue. */
export function readManifestToken(
  token: string,
): { seq: Seq; check: HistoryCheck; inner: string } | null {
  const first = token.indexOf(".");
  const second = first < 0 ? -1 : token.indexOf(".", first + 1);
  if (second < 0) return null;
  const digits = token.slice(0, first);
  const check = token.slice(first + 1, second);
  if (!/^(0|[1-9][0-9]{0,18})$/.test(digits) || !isHistoryCheck(check)) return null;
  const seq = BigInt(digits);
  if (!isSeq(seq)) return null;
  return { seq, check, inner: token.slice(second + 1) };
}

function expired(session: ManifestSession, ctx: StepContext): Advance<ManifestJob> {
  const response: ManifestSnapshotExpired = {
    ...stamp(ctx.config.cryptoPort, session.to, session.epoch, true),
    kind: "snapshot-expired",
  };
  return finished([sendEffect(session.to.connection, response)]);
}

export function startManifest(
  session: ManifestSession,
  request: ManifestRequest,
  ctx: StepContext,
): Advance<ManifestJob> {
  const token = request.pageToken === null ? null : readManifestToken(request.pageToken);
  // A token this server did not issue names no snapshot it can serve (FR-121).
  if (request.pageToken !== null && token === null) return expired(session, ctx);
  const query: ManifestQuery = {
    vault: session.audience.vault,
    snapshot: token?.seq ?? null,
    pageToken: token?.inner ?? null,
    pageSize: null,
  };
  const snapshot = token === null ? null : { seq: token.seq, check: token.check };
  return { job: { session, snapshot }, plan: [{ kind: "read-manifest", query }] };
}

function isManifestFacts(value: unknown): value is ManifestFacts {
  if (typeof value !== "object" || value === null) return false;
  const facts = value as Partial<{ kind: string; files: unknown; snapshot: unknown }>;
  if (facts.kind === "snapshot-expired") return true;
  return (
    facts.kind === "page" &&
    Array.isArray(facts.files) &&
    typeof facts.snapshot === "object" &&
    facts.snapshot !== null
  );
}

export function advanceManifest(
  job: ManifestJob,
  value: unknown,
  ctx: StepContext,
): Advance<ManifestJob> {
  if (!isManifestFacts(value)) return { job, plan: [] };
  const { session } = job;
  if (value.kind === "snapshot-expired") return expired(session, ctx);
  const at = value.snapshot;
  // Every page of one manifest describes the same position (FR-121).
  if (job.snapshot !== null && (at.seq !== job.snapshot.seq || at.check !== job.snapshot.check)) {
    return expired(session, ctx);
  }
  const port = ctx.config.cryptoPort;
  const epoch = session.epoch;
  const response: ManifestPage = {
    ...stamp(port, session.to, epoch, true),
    kind: "manifest-page",
    snapshot: position(port, session.audience, epoch, at),
    totalFiles: value.totalFiles,
    files: value.files.map((file) => ({
      file: file.file,
      path: file.path,
      revision: { revision: file.revision, epoch },
      hash: file.hash,
      size: file.size,
      lastSeq: file.lastSeq,
    })),
    nextPageToken:
      value.nextPageToken === null
        ? null
        : manifestToken({ seq: at.seq, check: at.check }, value.nextPageToken),
  };
  return finished([sendEffect(session.to.connection, response)]);
}

// Offers.

/**
 * Decides one reconcile offer of content H at path P with Table K, inside the operation pipeline
 * (FR-067, FR-069, FR-073). The pipeline has already answered a repeated operation ID from its
 * record, so this sees only offers it has not decided.
 *
 * - Table K reads the live files at K and at nested paths, the live copies made from K, and the
 *   revisions that hold H at K or of the file live at K. A delete revision only repeats the
 *   content of the revision before it, so row 4 counts live revisions only. Row 6 also counts a
 *   delete revision at K: retention keeps a deleted file's newest revision after the live ones
 *   before it, so content deleted there is not committed again as a new file.
 * - A match against history counts only while the vault still holds H's bytes (FR-069, SP-132).
 * - `matched-history` records the outcome and pins H for a further retention window in the same
 *   commit (FR-069, data-model section 7). The store confirms H is held inside that commit, so
 *   content lost meanwhile is answered `content-missing`, and the retry is decided again.
 * - A repeated offer never makes a second copy (FR-073). Row 3 finds the copy a first offer made.
 *   An offer at K that only a nested path blocks makes a copy whose `conflictCopyOf` names the
 *   blocking file and K, so a repeat of it is answered `already-present` naming that copy.
 * - Content the decision stores and the vault lacks is answered `content-missing`, and a full vault
 *   `retry-later`, by the pipeline, recording nothing (FR-025).
 */
export function decideOfferOp(d: DecideContext, op: ReconcileOffer): Next {
  const { first, second } = d.job.gathered as { first: OpFacts; second: OpFacts | null };
  const paths = d.ctx.config.paths;
  const hash = op.content.hash;
  const withContent = (files: readonly File[]): LiveContent[] =>
    files.flatMap((file) => {
      const latest = revisionIn([second, first], file.latestRevision);
      return latest === null ? [] : [{ file, contentHash: latest.contentHash }];
    });
  const copies = withContent(first.copies ?? []);
  const decision = decideOffer({
    path: op.path,
    content: hash,
    fromQueuedOperation: op.fromQueuedOperation,
    liveFiles: withContent(first.liveFiles),
    copies,
    history: (first.history ?? []).filter((r) => r.contentHash === hash),
    contentHeld: first.heldHashes.includes(hash),
    paths,
  });
  const size = sizeOf(first, hash, op.content.size);
  switch (decision.outcome) {
    case "path-rejected":
      return recordOnly("path-rejected", { reason: decision.reason });
    case "already-present":
      if (decision.row === 2) {
        const existing = decision.existing;
        return recordOnly("already-present", {
          revision: existing.latestRevision,
          file: existing.fileId,
          contentHash: hash,
          currentPath: existing.path,
        });
      }
      return namingCopy(decision.copy, hash);
    case "matched-history": {
      const { current, matched } = decision;
      return {
        kind: "draft",
        draft: {
          outcome: "matched-history",
          // The matched revision holds H. The device then takes the current revision (SP-131).
          result: {
            revision: matched.revisionId,
            file: current.fileId,
            contentHash: hash,
            currentPath: current.path,
          },
          entry: null,
          holds: [],
          expectFiles: [{ file: current.fileId, latestRevision: current.latestRevision }],
          storesContent: [],
          pins: [hash],
        },
      };
    }
    case "conflict-copy": {
      const key = paths.canonicalKey(op.path);
      const original = decision.original;
      if (original === null) {
        // FR-073: an earlier offer of H at K, blocked the same way, already made this copy.
        const made = copies.find(
          (copy) => copy.file.conflictCopyOf?.canonicalKey === key && copy.contentHash === hash,
        );
        if (made !== undefined) return namingCopy(made.file, hash);
      }
      // With no file at K, the copy is made from the first live file whose path blocks K.
      const from =
        original ?? (first.liveFiles.find((f) => f.path === decision.nestedPaths[0]) as File);
      return withCopyPath(d, op.path, from.fileId, (path, revisionId) => ({
        kind: "draft",
        draft: conflictCopyDraft({
          vault: d.job.session.audience.vault,
          operationId: op.operationId,
          origin: "device",
          paths,
          original: from,
          fileId: newFileId(d.ctx.random),
          revisionId,
          path,
          contentHash: hash,
          size,
          ...(original === null ? { madeFrom: key } : {}),
        }),
      }));
    }
    case "held-local":
      return recordOnly("held-local", { reason: decision.reason });
    case "committed": {
      const fileId = newFileId(d.ctx.random);
      return {
        kind: "draft",
        draft: {
          outcome: "committed",
          result: { file: fileId, currentPath: op.path, contentHash: hash },
          entry: {
            kind: "create",
            fileId: null,
            revisions: [
              revisionInput(d, null, null, {
                fileId,
                path: op.path,
                contentHash: hash,
                size,
                state: "live",
                changes: ["content", "path"],
                base: null,
              }),
            ],
            members: [],
            plain: [write(fileId, op.path, hash)],
            resultRevision: 0,
          },
          holds: [],
          expectFiles: [{ file: fileId, latestRevision: "absent" }],
          storesContent: [hash],
        },
      };
    }
    default:
      return decision satisfies never;
  }
}

/** `already-present` naming a live conflict copy: `copy` takes the place of `revision` and `file`. */
function namingCopy(copy: File, hash: ContentHash): Next {
  return recordOnly("already-present", {
    copy: { file: copy.fileId, path: copy.path, revision: copy.latestRevision },
    contentHash: hash,
    currentPath: copy.path,
  });
}

/** Starts deciding an accepted offer request's offers, in listed order (FR-069). */
export function startOffers(
  session: PushSession,
  request: OfferRequest,
  ctx: StepContext,
): Advance<PushJob> {
  return startPush(session, request.offers, ctx, "offer-result");
}
