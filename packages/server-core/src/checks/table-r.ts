/**
 * Table R as one pure function, `evaluateChecks` (FR-015, machine-interface section 4.4).
 *
 * The checks run in the table's order and the first failure wins. Authentication always ran
 * before this function, but check 1 is still reported first. Every skip rule of the note to
 * Table R and of section 4.4 is applied here and nowhere else:
 *
 * | Request or value | Skips |
 * |---|---|
 * | Cold-start requests | 4b, 5, 8, 10 |
 * | Cold-start begin | Also 7. Also 6 when it names no lineage or an authentic lineage with no record |
 * | Repeat of a known cold-start ID | 6 and 7 |
 * | Epoch on record as earlier | 4b |
 * | Cursor or seen position below the retention floor | That position's history comparison at 4b |
 * | Transfer requests | 7 onward. With a valid cold-start ID, also 4b and 5 |
 *
 * After a secret replacement, a value that fails 4a is answered `epoch-mismatch`, except that a
 * cold-start request's failing epoch or position is treated as absent, and a cold-start begin's
 * failing lineage is treated as naming no lineage.
 */
import {
  type CheckId,
  type ColdStartId,
  type CryptoPort,
  type DecodedRequest,
  type DeviceId,
  type EpochId,
  isColdStartKind,
  type JournalPosition,
  type Readable,
  type RejectionCode,
  type RequestStage1,
  type Seq,
  type SignedEpoch,
  type SignedLineage,
  type VaultId,
} from "@obsidockd/protocol";
import {
  type Audience,
  judgePosition,
  verifyEpoch,
  verifyLineage,
  verifyPosition,
} from "../journal/positions.js";
import type { ColdStartRecord, OwnerAlert, RequestFacts } from "../ports/index.js";

export const PLAIN_FILE_PENDING = "plain-file-pending";

export type AuthView =
  | { readonly kind: "valid"; readonly device: DeviceId; readonly issuedUnderEpoch: EpochId }
  | { readonly kind: "invalid" };

export interface RequestView {
  /** False for a transfer request. */
  readonly sequenced: boolean;
  readonly stage1: RequestStage1;
  /** Stage 2, or null when no codec exists for the request's version. */
  readonly decoded: DecodedRequest | null;
  /** SHA-256 of the canonical request, or null when stage 2 failed (FR-059). */
  readonly digest: Uint8Array | null;
}

export interface CheckContext {
  readonly request: RequestView;
  readonly auth: AuthView;
  /** Null when no valid token let the facts be read. */
  readonly facts: RequestFacts | null;
  readonly floor: Seq;
  readonly supportedVersions: readonly number[];
  readonly cryptoPort: CryptoPort;
}

export type CheckAlert = Extract<
  OwnerAlert["kind"],
  "unverified-value" | "superseded-lineage" | "restore-suspected"
>;

export interface Rejected {
  readonly kind: "rejected";
  readonly check: CheckId;
  readonly code: RejectionCode;
  readonly reason: string | null;
  readonly supportedVersions: readonly number[] | null;
  readonly alert: CheckAlert | null;
  /** Check 4b begins sync hold `restore-suspected`, naming every epoch the request carries (FR-080, FR-116). */
  readonly hold: { readonly evidenceEpochs: readonly EpochId[] } | null;
  /** Whether the token identified a device, so the rejection may be recorded for it (FR-015). */
  readonly device: DeviceId | null;
}

export interface Accepted {
  readonly kind: "accepted";
  readonly device: DeviceId;
  /** The record that answers a repeated cold-start begin (FR-062). */
  readonly coldStartRepeat: ColdStartRecord | null;
  /** A cold-start begin whose lineage failed 4a after a secret replacement names no lineage. */
  readonly namesNoLineage: boolean;
  /** A transfer's cold-start ID that is valid, so it stood in for a matching epoch (FR-095). */
  readonly coldStartTransfer: ColdStartId | null;
}

export type CheckVerdict = Accepted | Rejected;

function value<T>(field: Readable<T>): T | null {
  return field.kind === "value" ? field.value : null;
}

function present<T>(field: Readable<T>): boolean {
  return field.kind !== "absent";
}

/** The values whose authenticity check 4a decides, after 4a's secret-replacement rules. */
interface Values {
  epoch: SignedEpoch | null;
  lineage: SignedLineage | null;
  priorLineage: SignedLineage | null;
  cursor: JournalPosition | null;
  seen: JournalPosition | null;
}

function distinct<T>(list: readonly T[]): T[] {
  return [...new Set(list)];
}

/** Every epoch the request carries or binds to a lineage or position (FR-116). */
function epochsOf(values: Values): EpochId[] {
  return distinct(
    [
      values.epoch?.epoch,
      values.lineage?.epoch,
      values.priorLineage?.epoch,
      values.cursor?.epoch,
      values.seen?.epoch,
    ].filter((epoch): epoch is EpochId => epoch !== undefined),
  );
}

export function evaluateChecks(context: CheckContext): CheckVerdict {
  const { request, auth, facts } = context;
  const stage1 = request.stage1;
  const device = auth.kind === "valid" ? auth.device : null;
  const reject = (
    check: CheckId,
    code: RejectionCode,
    more: Partial<Pick<Rejected, "reason" | "supportedVersions" | "alert" | "hold">> = {},
  ): Rejected => ({
    kind: "rejected",
    check,
    code,
    reason: more.reason ?? null,
    supportedVersions: more.supportedVersions ?? null,
    alert: more.alert ?? null,
    hold: more.hold ?? null,
    device,
  });

  // 1. Protocol version.
  const version = value(stage1.version);
  if (version === null || !context.supportedVersions.includes(version)) {
    return reject("1", "version-unsupported", { supportedVersions: context.supportedVersions });
  }

  // 2. Token valid and authorised for this vault.
  if (auth.kind !== "valid" || facts === null) return reject("2", "not-authorized");
  const vault: VaultId | null = value(stage1.vault);
  if (vault === null) return reject("2", "not-authorized");
  const meta = facts.meta;
  const current = meta.currentEpoch;

  // 3. Token not suspended after a restore (FR-083).
  if (meta.devicesSuspendedSince !== null && auth.issuedUnderEpoch !== current) {
    return reject("3", "device-suspended");
  }

  // 4. No sync hold, and no unfinished startup plain-file change (FR-080, FR-135).
  if (meta.syncHold !== null)
    return reject("4", "sync-unavailable", { reason: meta.syncHold.reason });
  if (facts.plainFilesPending)
    return reject("4", "sync-unavailable", { reason: PLAIN_FILE_PENDING });

  const kind = value(stage1.kind);
  const coldStart = request.sequenced && kind !== null && isColdStartKind(kind);
  const begin = request.sequenced && kind === "cold-start-begin";
  const to: Audience = { vault, device: auth.device };
  const port = context.cryptoPort;

  // 4a. Every epoch, lineage and position is authentic. An unreadable value is not.
  const values: Values = {
    epoch: value(stage1.epoch),
    lineage: value(stage1.lineage),
    priorLineage: begin ? value(stage1.priorLineage) : null,
    cursor: value(stage1.cursor),
    seen: value(stage1.seen),
  };
  const authentic = {
    epoch: !present(stage1.epoch) || (values.epoch !== null && verifyEpoch(port, to, values.epoch)),
    lineage:
      !present(stage1.lineage) ||
      (values.lineage !== null && verifyLineage(port, to, values.lineage)),
    priorLineage:
      !begin ||
      !present(stage1.priorLineage) ||
      (values.priorLineage !== null && verifyLineage(port, to, values.priorLineage)),
    cursor:
      !present(stage1.cursor) ||
      (values.cursor !== null && verifyPosition(port, to, values.cursor)),
    seen: !present(stage1.seen) || (values.seen !== null && verifyPosition(port, to, values.seen)),
  };
  let namesNoLineage = false;
  if (!Object.values(authentic).every(Boolean)) {
    if (!meta.secretReplaced) {
      return reject("4a", "identity-conflict", {
        reason: "unverified-value",
        alert: "unverified-value",
      });
    }
    // A cold-start request's failing epoch or position counts as absent, and only a begin may
    // also have its failing lineage count as naming no lineage.
    const lineageFails = !authentic.lineage || !authentic.priorLineage;
    if (!coldStart || (lineageFails && !begin)) return reject("4a", "epoch-mismatch");
    if (!authentic.epoch) values.epoch = null;
    if (!authentic.cursor) values.cursor = null;
    if (!authentic.seen) values.seen = null;
    if (lineageFails) {
      values.lineage = null;
      values.priorLineage = null;
      namesNoLineage = true;
    }
  }

  // A transfer's cold-start ID stands in for a matching epoch only when it is valid (FR-095).
  const deviceRecord = facts.device;
  const coldStartId = value(stage1.coldStartId);
  const record = facts.coldStart;
  const coldStartTransfer =
    !request.sequenced &&
    coldStartId !== null &&
    record !== null &&
    record.coldStartId === coldStartId &&
    record.deviceId === auth.device &&
    values.lineage !== null &&
    record.lineage === values.lineage.lineage &&
    deviceRecord?.currentLineage === values.lineage.lineage
      ? coldStartId
      : null;

  // 4b. Authentic values lie in the current history (FR-079, FR-080).
  const epochs = epochsOf(values);
  const earlier = epochs.some((epoch) =>
    facts.epochRecords.some((r) => r.epoch === epoch && r.status === "earlier"),
  );
  if (!coldStart && coldStartTransfer === null && !earlier) {
    const head = facts.vault?.head ?? (0n as Seq);
    const unknownEpoch = epochs.some((epoch) => !facts.epochRecords.some((r) => r.epoch === epoch));
    const unknownLineage = [values.lineage, values.priorLineage].some(
      (lineage) =>
        lineage !== null && !facts.lineageRecords.some((r) => r.lineage === lineage.lineage),
    );
    const outside = [values.cursor, values.seen].some((position) => {
      if (position === null || position.epoch !== current) return false;
      const recorded = facts.positionRecords.find((r) => r.seq === position.seq);
      const verdict = judgePosition(position, head, context.floor, recorded);
      return verdict === "ahead" || verdict === "differs";
    });
    if (unknownEpoch || unknownLineage || outside) {
      return reject("4b", "cursor-outside-history", {
        alert: "restore-suspected",
        hold: { evidenceEpochs: epochs },
      });
    }
  }

  // 5. Every epoch the request carries or names is the current one (FR-005, FR-076).
  if (!coldStart && coldStartTransfer === null) {
    const named = [...epochs, ...stage1.revisionEpochs];
    if (values.epoch === null || named.some((epoch) => epoch !== current)) {
      return reject("5", "epoch-mismatch");
    }
  }

  // 6. The nonce lineage is the device's current lineage (FR-060).
  const repeat = begin && record !== null && record.deviceId === auth.device ? record : null;
  const currentLineage = deviceRecord?.currentLineage ?? null;
  if (begin) {
    const named = values.priorLineage ?? values.lineage;
    const onRecord =
      named !== null && facts.lineageRecords.some((r) => r.lineage === named.lineage);
    if (repeat === null && named !== null && onRecord && named.lineage !== currentLineage) {
      return reject("6", "identity-conflict", {
        reason: "superseded-lineage",
        alert: "superseded-lineage",
      });
    }
  } else if ((values.lineage?.lineage ?? null) !== currentLineage) {
    // A cold-start request naming an authentic lineage with no record is a lost lineage, as after
    // a restore, and is answered as check 4b answers it (decision BJ). Only a lineage on record
    // that is not the current one is superseded.
    const lost =
      coldStart &&
      values.lineage !== null &&
      !facts.lineageRecords.some((r) => r.lineage === values.lineage?.lineage);
    if (lost) {
      return reject("4b", "cursor-outside-history", {
        alert: "restore-suspected",
        hold: { evidenceEpochs: epochs },
      });
    }
    return reject("6", "identity-conflict", {
      reason: "superseded-lineage",
      alert: "superseded-lineage",
    });
  }

  const accepted: Accepted = {
    kind: "accepted",
    device: auth.device,
    coldStartRepeat: repeat,
    namesNoLineage,
    coldStartTransfer,
  };
  // Transfer requests stop after check 6 (FR-095). A body that cannot be read is still refused.
  if (!request.sequenced) {
    if (request.decoded === null || request.decoded.kind !== "request") {
      return reject("11", "envelope-unsupported", {
        reason: request.decoded?.kind === "malformed" ? request.decoded.reason : "unreadable",
      });
    }
    return accepted;
  }

  // 7. The counter is higher than the last accepted (FR-059).
  const counter = value(stage1.counter);
  const lastCounter = deviceRecord?.lastCounter ?? null;
  if (!begin && counter !== null && lastCounter !== null && counter <= lastCounter) {
    const last = deviceRecord?.lastRequestDigest ?? null;
    const same =
      counter === lastCounter &&
      request.digest !== null &&
      last !== null &&
      request.digest.length === last.length &&
      request.digest.every((byte, i) => byte === last[i]);
    return reject("7", same ? "request-duplicate" : "nonce-regressed");
  }

  // 8 and 10. The cursor is at or above the floor and the last declared cursor (FR-056, FR-061).
  if (!coldStart && values.cursor !== null) {
    if (values.cursor.seq < context.floor) return reject("8", "cursor-expired");
    const declared = deviceRecord?.lastDeclaredCursor ?? null;
    if (declared !== null && values.cursor.seq < declared) return reject("10", "cursor-regressed");
  }

  // 11. The request is well formed and its envelope field is empty (FR-092).
  const decoded = request.decoded;
  if (decoded === null || decoded.kind === "malformed") {
    return reject("11", "envelope-unsupported", {
      reason: decoded === null ? "unreadable" : decoded.reason,
    });
  }
  if (kind === "pull" && values.cursor === null) {
    return reject("11", "envelope-unsupported", { reason: "a pull names a cursor" });
  }

  // 12. No base, delete or move in a cold-start request, and no push while a reconcile is open.
  if (decoded.kind === "cold-start-violation") {
    return reject("12", "cold-start-violation", { reason: decoded.reason });
  }
  if ((kind === "push" || kind === "confirm-held") && deviceRecord?.reconcileOpen === true) {
    return reject("12", "cold-start-violation", { reason: "the reconcile is still open" });
  }
  return accepted;
}
