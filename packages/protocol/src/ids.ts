/**
 * Identifier types and authenticated value shapes (data-model sections 1.2 and 1.3).
 *
 * Every identifier is a string with one text form per value. The guards reject any other spelling,
 * including base64url with non-zero trailing bits, so two strings never name the same bytes.
 */
import { base64UrlEncode, isBase64UrlOfLength } from "./base64url.js";
import type { Seq } from "./numbers.js";
import { isWellFormedString } from "./text.js";

export type OperationId = string & { readonly __brand: "OperationId" };
export type FileId = string & { readonly __brand: "FileId" };
export type RevisionId = string & { readonly __brand: "RevisionId" };
export type LineageId = string & { readonly __brand: "LineageId" };
export type ColdStartId = string & { readonly __brand: "ColdStartId" };
export type HoldId = string & { readonly __brand: "HoldId" };
export type EpochId = string & { readonly __brand: "EpochId" };
export type ContentHash = string & { readonly __brand: "ContentHash" };
export type HistoryCheck = string & { readonly __brand: "HistoryCheck" };
export type AuthTag = string & { readonly __brand: "AuthTag" };
export type VaultPath = string & { readonly __brand: "VaultPath" };
export type CanonicalKey = string & { readonly __brand: "CanonicalKey" };

/** A vault's identifier. The data model gives it no format, so it is a plain string. */
export type VaultId = string;
/** A device's identifier. The data model gives it no format, so it is a plain string. */
export type DeviceId = string;

const ID_BYTES = 16;
const DIGEST_BYTES = 32;

function isId16(value: unknown): boolean {
  return typeof value === "string" && isBase64UrlOfLength(value, ID_BYTES);
}
function isDigest32(value: unknown): boolean {
  return typeof value === "string" && isBase64UrlOfLength(value, DIGEST_BYTES);
}

export function isOperationId(value: unknown): value is OperationId {
  return isId16(value);
}
export function isFileId(value: unknown): value is FileId {
  return isId16(value);
}
export function isRevisionId(value: unknown): value is RevisionId {
  return isId16(value);
}
export function isLineageId(value: unknown): value is LineageId {
  return isId16(value);
}
export function isColdStartId(value: unknown): value is ColdStartId {
  return isId16(value);
}
export function isHoldId(value: unknown): value is HoldId {
  return isId16(value);
}
export function isHistoryCheck(value: unknown): value is HistoryCheck {
  return isDigest32(value);
}
export function isAuthTag(value: unknown): value is AuthTag {
  return isDigest32(value);
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTENT_HASH = /^sha256:[0-9a-f]{64}$/;

/** A lowercase version 4 UUID. */
export function isEpochId(value: unknown): value is EpochId {
  return typeof value === "string" && UUID_V4.test(value);
}

/** `sha256:` followed by 64 lowercase hex characters. */
export function isContentHash(value: unknown): value is ContentHash {
  return typeof value === "string" && CONTENT_HASH.test(value);
}

/**
 * A relative path in its original spelling. Whether the path is acceptable is the path interface's
 * decision (Table C row 1), so the codec only requires a string with one UTF-8 form.
 */
export function isVaultPath(value: unknown): value is VaultPath {
  return typeof value === "string" && isWellFormedString(value);
}

/** An opaque string from the path interface. */
export function isCanonicalKey(value: unknown): value is CanonicalKey {
  return typeof value === "string" && isWellFormedString(value);
}

export function isVaultId(value: unknown): value is VaultId {
  return typeof value === "string" && isWellFormedString(value);
}

export function isDeviceId(value: unknown): value is DeviceId {
  return typeof value === "string" && isWellFormedString(value);
}

function exactly(bytes: Uint8Array, length: number, name: string): Uint8Array {
  if (bytes.length !== length) throw new RangeError(`${name} needs exactly ${length} bytes`);
  return bytes;
}

/** Builds an identifier from 16 random bytes. Throws `RangeError` for any other length. */
export function operationIdFromBytes(bytes: Uint8Array): OperationId {
  return base64UrlEncode(exactly(bytes, ID_BYTES, "OperationId")) as OperationId;
}
export function fileIdFromBytes(bytes: Uint8Array): FileId {
  return base64UrlEncode(exactly(bytes, ID_BYTES, "FileId")) as FileId;
}
export function revisionIdFromBytes(bytes: Uint8Array): RevisionId {
  return base64UrlEncode(exactly(bytes, ID_BYTES, "RevisionId")) as RevisionId;
}
export function lineageIdFromBytes(bytes: Uint8Array): LineageId {
  return base64UrlEncode(exactly(bytes, ID_BYTES, "LineageId")) as LineageId;
}
export function coldStartIdFromBytes(bytes: Uint8Array): ColdStartId {
  return base64UrlEncode(exactly(bytes, ID_BYTES, "ColdStartId")) as ColdStartId;
}
export function holdIdFromBytes(bytes: Uint8Array): HoldId {
  return base64UrlEncode(exactly(bytes, ID_BYTES, "HoldId")) as HoldId;
}
export function historyCheckFromBytes(bytes: Uint8Array): HistoryCheck {
  return base64UrlEncode(exactly(bytes, DIGEST_BYTES, "HistoryCheck")) as HistoryCheck;
}
export function authTagFromBytes(bytes: Uint8Array): AuthTag {
  return base64UrlEncode(exactly(bytes, DIGEST_BYTES, "AuthTag")) as AuthTag;
}

const HEX = "0123456789abcdef";

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += HEX.charAt(byte >> 4) + HEX.charAt(byte & 15);
  return out;
}

/** Builds an `EpochId` from 16 random bytes by setting the version 4 and variant bits. */
export function epochIdFromBytes(bytes: Uint8Array): EpochId {
  const b = Uint8Array.from(exactly(bytes, ID_BYTES, "EpochId"));
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` as EpochId;
}

/** Builds a `ContentHash` from a 32-byte SHA-256 digest. */
export function contentHashFromDigest(digest: Uint8Array): ContentHash {
  return `sha256:${hex(exactly(digest, DIGEST_BYTES, "ContentHash"))}` as ContentHash;
}

/** Table of section 1.3. The tag covers domain, vault, device, epoch. */
export interface SignedEpoch {
  readonly epoch: EpochId;
  readonly tag: AuthTag;
}

/** The tag covers domain, vault, device, lineage and epoch. */
export interface SignedLineage {
  readonly lineage: LineageId;
  readonly epoch: EpochId;
  readonly tag: AuthTag;
}

/** The tag covers domain, vault, device, epoch, `seq` and `check`. */
export interface JournalPosition {
  readonly seq: Seq;
  readonly check: HistoryCheck;
  readonly epoch: EpochId;
  readonly tag: AuthTag;
}

/** Not authenticated. The epoch is compared in check 5 (FR-005). */
export interface RevisionRef {
  readonly revision: RevisionId;
  readonly epoch: EpochId;
}
