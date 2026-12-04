/** Requests in their wire form, signed for a device, for the pipeline and Table R tests. */
import {
  type ColdStartId,
  type ContentHash,
  type Counter,
  canonicalRequest,
  type DeviceReport,
  decodeRequestV1,
  type EpochId,
  encodeRequest,
  type FileId,
  type HistoryCheck,
  type JournalPosition,
  type LineageId,
  type Operation,
  type OperationId,
  type ReconcileOffer,
  type Request,
  type RevisionId,
  readStage1,
  type Seq,
  type SequencedRequest,
  type SignedEpoch,
  type SignedLineage,
  sha256,
  toCounter,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import { FixedSecretCrypto } from "@obsidockd/protocol/testing";
import type { RequestView } from "#src/checks/table-r.js";
import { signEpoch, signLineage, signPosition } from "#src/journal/positions.js";

export const PORT = new FixedSecretCrypto();
export const VAULT = "vault-1";
export const DEVICE_A = "device-a";
export const DEVICE_B = "device-b";
export const E1 = "11111111-1111-4111-8111-111111111111" as EpochId;
export const E0 = "00000000-0000-4000-8000-0000000000e0" as EpochId;
export const E9 = "99999999-9999-4999-8999-999999999999" as EpochId;
export const L1 = "AQEBAQEBAQEBAQEBAQEBAQ" as LineageId;
export const L0 = "AAAAAAAAAAAAAAAAAAAAAQ" as LineageId;
export const L2 = "AgICAgICAgICAgICAgICAg" as LineageId;
export const COLD = "AwMDAwMDAwMDAwMDAwMDAw" as ColdStartId;

export const REPORT: DeviceReport = {
  queueLength: 1,
  blockedCount: 0,
  heldCount: 0,
  missingCount: 0,
  lastErrorCode: null,
  protocolVersion: 1,
  softwareVersion: "test",
};

export interface Signer {
  readonly device: string;
  epoch(epoch?: EpochId): SignedEpoch;
  lineage(lineage?: LineageId, epoch?: EpochId): SignedLineage;
  position(seq: bigint, check: HistoryCheck, epoch?: EpochId): JournalPosition;
}

export function signer(device: string = DEVICE_A, port = PORT): Signer {
  const to = { vault: VAULT, device };
  return {
    device,
    epoch: (epoch = E1) => signEpoch(port, to, epoch),
    lineage: (lineage = L1, epoch = E1) => signLineage(port, to, lineage, epoch),
    position: (seq, check, epoch = E1) => signPosition(port, to, epoch, toSeq(seq), check),
  };
}

export interface Envelope {
  readonly epoch?: SignedEpoch | null;
  readonly lineage?: SignedLineage | null;
  readonly counter?: bigint;
  readonly cursor?: JournalPosition | null;
  readonly seen?: JournalPosition | null;
}

function envelope(sign: Signer, options: Envelope) {
  return {
    version: 1,
    vault: VAULT,
    epoch: options.epoch === undefined ? sign.epoch() : options.epoch,
    nonce: {
      lineage: options.lineage === undefined ? sign.lineage() : options.lineage,
      counter: toCounter(options.counter ?? 6n) as Counter,
    },
    cursor: options.cursor ?? null,
    seen: options.seen ?? null,
    report: REPORT,
  };
}

export function pull(
  sign: Signer,
  options: Envelope & { memberOffset?: number | null; pageSize?: number | null } = {},
): SequencedRequest {
  return {
    ...envelope(sign, options),
    kind: "pull",
    memberOffset: options.memberOffset ?? null,
    pageSize: options.pageSize ?? null,
  } as SequencedRequest;
}

export function push(
  sign: Signer,
  operations: Operation[],
  options: Envelope = {},
): SequencedRequest {
  return { ...envelope(sign, options), kind: "push", operations } as SequencedRequest;
}

export function report(sign: Signer, options: Envelope = {}): SequencedRequest {
  return { ...envelope(sign, options), kind: "report" } as SequencedRequest;
}

export function begin(
  sign: Signer,
  options: Envelope & { priorLineage?: SignedLineage | null; coldStartId?: ColdStartId } = {},
): SequencedRequest {
  return {
    ...envelope(sign, { lineage: null, ...options }),
    kind: "cold-start-begin",
    coldStartId: options.coldStartId ?? COLD,
    priorLineage: options.priorLineage ?? null,
  } as SequencedRequest;
}

export function manifest(sign: Signer, options: Envelope = {}): SequencedRequest {
  return {
    ...envelope(sign, options),
    kind: "manifest",
    coldStartId: COLD,
    pageToken: null,
  } as SequencedRequest;
}

export function offer(
  sign: Signer,
  offers: ReconcileOffer[],
  options: Envelope = {},
): SequencedRequest {
  return {
    ...envelope(sign, options),
    kind: "offer",
    coldStartId: COLD,
    offers,
  } as SequencedRequest;
}

/** The wire form a device would send. */
export function wire(request: Request): Record<string, unknown> {
  return encodeRequest(request) as Record<string, unknown>;
}

/** What the request pipeline builds from a body before it calls `evaluateChecks`. */
export function viewOf(body: unknown, sequenced = true): RequestView {
  const decoded = decodeRequestV1(body);
  const digest =
    sequenced && decoded.kind === "request"
      ? sha256(canonicalRequest(decoded.request as SequencedRequest))
      : null;
  return { sequenced, stage1: readStage1(body), decoded, digest };
}

export function opId(byte: number): OperationId {
  return Buffer.alloc(16, byte).toString("base64url") as OperationId;
}

export function editOp(
  operationId: OperationId,
  file: FileId,
  base: RevisionId,
  hash: ContentHash,
  size = 1,
  epoch: EpochId = E1,
): Operation {
  return {
    operationId,
    envelope: null,
    kind: "edit",
    file,
    base: { revision: base, epoch },
    content: { hash, size },
  };
}

export function createOp(
  operationId: OperationId,
  at: string,
  hash: ContentHash,
  size = 1,
): Operation {
  return {
    operationId,
    envelope: null,
    kind: "create",
    path: at as VaultPath,
    content: { hash, size },
  };
}

export const seqOf = (value: bigint): Seq => toSeq(value);
