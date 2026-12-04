/**
 * Two-stage decoding (wire-protocol section 3, rules W1 to W6).
 *
 * Stage 1 reads only the fields Table R needs and never fails. A field that cannot be read is
 * reported as `unreadable`, and the server must treat an unreadable epoch, lineage or journal
 * position as unauthentic (check 4a). Stage 2 validates the whole body at check 11.
 */
import type {
  ColdStartId,
  EpochId,
  JournalPosition,
  SignedEpoch,
  SignedLineage,
  VaultId,
} from "../ids.js";
import { isColdStartId, isEpochId, isVaultId } from "../ids.js";
import type { Request, Response } from "../messages/all.js";
import { isColdStartKind, SEQUENCED_KINDS, type SequencedEnvelope } from "../messages/requests.js";
import type { CapabilitiesResponse, Hint } from "../messages/transfer.js";
import type { Counter, SafeCount } from "../numbers.js";
import {
  anyRequest,
  capabilitiesRequest,
  capabilitiesResponse,
  hint,
  journalPosition,
  response,
  sequencedEnvelope,
  sequencedRequest,
  signedEpoch,
  signedLineage,
  transferRequest,
} from "./messages.js";
import { type Decoded, fail, ok } from "./result.js";
import { type Codec, counter, guardedString, isPlainRecord, oneOf, safeCount } from "./schema.js";

/** What stage 1 found in one field. */
export type Readable<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "value"; readonly value: T };

export const REQUEST_KINDS = [
  ...SEQUENCED_KINDS,
  "upload-status",
  "upload-chunk",
  "download",
  "capabilities",
] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

const TRANSFER_KINDS: readonly string[] = ["upload-status", "upload-chunk", "download"];

/**
 * The envelope fields Table R needs. Absent and `null` read the same. Interpretation: a missing
 * or unreadable `counter` is never compared at check 7. The request then fails stage 2, so it ends
 * at check 11 whatever the earlier checks say.
 */
export interface RequestStage1 {
  readonly version: Readable<SafeCount>;
  readonly kind: Readable<RequestKind>;
  readonly vault: Readable<VaultId>;
  readonly epoch: Readable<SignedEpoch>;
  /** The nonce lineage of a sequenced request, or the lineage of a transfer request. */
  readonly lineage: Readable<SignedLineage>;
  /** The lineage a cold-start begin names. */
  readonly priorLineage: Readable<SignedLineage>;
  readonly counter: Readable<Counter>;
  readonly cursor: Readable<JournalPosition>;
  readonly seen: Readable<JournalPosition>;
  readonly coldStartId: Readable<ColdStartId>;
  /** The epoch of every readable revision reference the request names (check 5). */
  readonly revisionEpochs: readonly EpochId[];
}

function read<T>(source: unknown, key: string, codec: Codec<T>): Readable<T> {
  if (!isPlainRecord(source) || !Object.hasOwn(source, key)) return { kind: "absent" };
  const raw = source[key];
  if (raw === undefined || raw === null) return { kind: "absent" };
  const r = codec.decode(raw, key);
  return r.ok ? { kind: "value", value: r.value } : { kind: "unreadable" };
}

const requestKind = oneOf("request kind", REQUEST_KINDS);
const vaultIdCodec = guardedString("vault ID", isVaultId);
const coldStartIdCodec = guardedString("cold-start ID", isColdStartId);

/** Collects the epoch of every readable `{ revision, epoch }` reference under `base` and `source`. */
function revisionEpochsOf(raw: Record<string, unknown>): EpochId[] {
  const out: EpochId[] = [];
  const take = (ref: unknown): void => {
    if (isPlainRecord(ref) && isEpochId(ref.epoch)) out.push(ref.epoch);
  };
  const items = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
  for (const op of items(raw.operations)) {
    if (!isPlainRecord(op)) continue;
    take(op.base);
    for (const member of items(op.members)) {
      if (isPlainRecord(member)) take(member.base);
    }
  }
  if (isPlainRecord(raw.source)) take(raw.source.revision);
  return out;
}

/** Stage 1. Total: it returns a value for any input. */
export function readStage1(raw: unknown): RequestStage1 {
  const kind = read(raw, "kind", requestKind);
  const isTransfer = kind.kind === "value" && TRANSFER_KINDS.includes(kind.value);
  const nonce = isPlainRecord(raw) ? raw.nonce : undefined;
  return {
    version: read(raw, "version", safeCount),
    kind,
    vault: read(raw, "vault", vaultIdCodec),
    epoch: read(raw, "epoch", signedEpoch),
    lineage: isTransfer
      ? read(raw, "lineage", signedLineage)
      : read(nonce, "lineage", signedLineage),
    priorLineage: read(raw, "priorLineage", signedLineage),
    counter: read(nonce, "counter", counter),
    cursor: read(raw, "cursor", journalPosition),
    seen: read(raw, "seen", journalPosition),
    coldStartId: read(raw, "coldStartId", coldStartIdCodec),
    revisionEpochs: isPlainRecord(raw) ? revisionEpochsOf(raw) : [],
  };
}

/** The result of stage 2 for a request. */
export type DecodedRequest =
  | { readonly kind: "request"; readonly request: Request }
  /**
   * A cold-start request that names a base revision, delete or move. Check 11 treats it as well
   * formed, so check 12 can reject it with `cold-start-violation` (rule W4).
   */
  | {
      readonly kind: "cold-start-violation";
      readonly envelope: SequencedEnvelope;
      readonly reason: string;
    }
  /** Fails check 11: the server answers `envelope-unsupported`. */
  | { readonly kind: "malformed"; readonly reason: string };

/** The fields rule W4 never ignores in a cold-start request. A null value names nothing. */
const FORBIDDEN_FIELDS: ReadonlyMap<string, string> = new Map([
  ["base", "names a base revision"],
  ["baseRevision", "names a base revision"],
  ["delete", "names a delete"],
  ["move", "names a move"],
  ["toPath", "names a move target"],
]);
const FORBIDDEN_KINDS: readonly unknown[] = ["delete", "move", "folder-move"];

/** What one object of a cold-start body names that the reconcile forbids, or null. */
function forbiddenName(item: Record<string, unknown>): string | null {
  if (Object.hasOwn(item, "kind") && FORBIDDEN_KINDS.includes(item.kind)) {
    return `names a ${item.kind}`;
  }
  for (const [field, meaning] of FORBIDDEN_FIELDS) {
    if (!Object.hasOwn(item, field)) continue;
    const value = item[field];
    if (value !== undefined && value !== null) return meaning;
  }
  return null;
}

/**
 * Rule W4's exception. The whole body of a cold-start request is searched, at every depth and before
 * any unknown field is ignored, for a base revision, a delete or a move. The search keeps its own
 * stack, so a deeply nested body cannot exhaust the call stack.
 */
export function findColdStartViolation(raw: Record<string, unknown>): string | null {
  const seen = new WeakSet<object>();
  const stack: { readonly value: unknown; readonly at: string }[] = [
    { value: raw, at: "the request" },
  ];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { value, at } = next;
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const element of value) stack.push({ value: element, at });
      continue;
    }
    const item = value as Record<string, unknown>;
    const found = forbiddenName(item);
    if (found !== null) return `${at} ${found}`;
    for (const key of Object.keys(item)) {
      stack.push({ value: item[key], at: value === raw ? key : at });
    }
  }
  return null;
}

/** Stage 2 for protocol version 1. */
export function decodeRequestV1(raw: unknown): DecodedRequest {
  if (!isPlainRecord(raw)) return { kind: "malformed", reason: "the body is not an object" };
  const kind = raw.kind;
  if (typeof kind !== "string") return { kind: "malformed", reason: "kind is missing" };

  if (kind === "capabilities") {
    const r = capabilitiesRequest.decode(raw, "request");
    return r.ok ? { kind: "request", request: r.value } : { kind: "malformed", reason: r.reason };
  }

  const isTransfer = TRANSFER_KINDS.includes(kind);
  if (!isTransfer && !(SEQUENCED_KINDS as readonly string[]).includes(kind)) {
    return { kind: "malformed", reason: `unknown request kind ${kind}` };
  }
  const version = raw.version;
  if (version !== 1) return { kind: "malformed", reason: "version 1 expected" };

  if (isTransfer) {
    const r = transferRequest.decode(raw, "request");
    return r.ok ? { kind: "request", request: r.value } : { kind: "malformed", reason: r.reason };
  }

  const envelope = sequencedEnvelope.decode(raw, "request");
  if (!envelope.ok) return { kind: "malformed", reason: envelope.reason };
  if (isColdStartKind(kind)) {
    const violation = findColdStartViolation(raw);
    if (violation !== null) {
      return {
        kind: "cold-start-violation",
        envelope: envelope.value as SequencedEnvelope,
        reason: violation,
      };
    }
  }
  const r = sequencedRequest.decode(raw, "request");
  return r.ok ? { kind: "request", request: r.value } : { kind: "malformed", reason: r.reason };
}

/** Decodes any request body, in the form of protocol version 1. */
export function decodeAnyRequest(raw: unknown): Decoded<Request> {
  return anyRequest.decode(raw, "request");
}

/** Decodes a response a device received. */
export function decodeResponse(raw: unknown): Decoded<Response> {
  return response.decode(raw, "response");
}

export function decodeCapabilitiesResponse(raw: unknown): Decoded<CapabilitiesResponse> {
  return capabilitiesResponse.decode(raw, "capabilities");
}

/** A hint carries a vault, an epoch and a head, and nothing else (FR-102). */
export function decodeHint(raw: unknown): Decoded<Hint> {
  return hint.decode(raw, "hint");
}

/** Wire rule W1: messages are JSON. Returns the parsed value, or why the text is not JSON. */
export function parseMessageText(body: string): Decoded<unknown> {
  try {
    return ok(JSON.parse(body) as unknown);
  } catch {
    return fail("the body is not valid JSON");
  }
}
