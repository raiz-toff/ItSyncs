/**
 * The canonical byte encoding (wire-protocol section 8, rule W5). It is used for digests and tags,
 * and never for transport. Fields are written in the order the protocol declares them.
 */
import type { JournalEntry } from "../entries.js";
import { type HistoryCheck, historyCheckFromBytes, type VaultId } from "../ids.js";
import type { SequencedRequest } from "../messages/requests.js";
import type { Counter, Seq } from "../numbers.js";
import { sha256 } from "../sha256.js";
import { ByteWriter } from "./bytes.js";
import { sequencedRequest } from "./messages.js";
import { bigintToBytes8 } from "./numbers.js";
import { canonicalBytes } from "./schema.js";

export { ByteWriter };

/** A domain label: the UTF-8 bytes of `obsidockd/v1/<name>`, length-prefixed. */
export function domainLabel(name: string): Uint8Array {
  return new ByteWriter().string(`obsidockd/v1/${name}`).toBytes();
}

/** A string: 4-byte big-endian length, then UTF-8 bytes. */
export function canonicalString(value: string): Uint8Array {
  return new ByteWriter().string(value).toBytes();
}

/** A `Seq` or `Counter`: 8 bytes, big-endian. */
export function canonicalU64(value: Seq | Counter): Uint8Array {
  return bigintToBytes8(value);
}

/** A safe integer: 8 bytes, big-endian. */
export function canonicalSafeInteger(value: number): Uint8Array {
  return new ByteWriter().safeInteger(value).toBytes();
}

/** `check(0)` of data-model section 1.3: the history check of a vault before its first entry. */
export function genesisCheck(vault: VaultId): HistoryCheck {
  const input = new ByteWriter().string("obsidockd/v1/genesis").string(vault).toBytes();
  return historyCheckFromBytes(sha256(input));
}

/**
 * The bytes whose SHA-256 is `DeviceRecord.lastRequestDigest` (FR-059). It covers every field,
 * including the nonce.
 */
export function canonicalRequest(request: SequencedRequest): Uint8Array {
  return canonicalBytes(sequencedRequest, request);
}

/**
 * The input of `entryDigest` (data-model section 1.3): kind, file ID, members, operation ID,
 * `autoMerged`, `holdId`, the envelope, then for every revision its ID, file ID, parents, content
 * hash, size, path, state and origin. The sequence and the epoch are not part of it, because the
 * chain adds the sequence itself and a restore must not change an entry's digest.
 */
export function canonicalJournalEntry(entry: JournalEntry): Uint8Array {
  const out = new ByteWriter();
  out.string(entry.kind);
  if (entry.file === null) out.absent();
  else out.present().string(entry.file);
  out.u32(entry.members.length);
  for (const member of entry.members) {
    out.string(member.file).string(member.revision).string(member.fromPath).string(member.toPath);
  }
  out.string(entry.operationId);
  out.boolean(entry.autoMerged);
  if (entry.holdId === null) out.absent();
  else out.present().string(entry.holdId);
  out.absent(); // the reserved envelope is always empty
  out.u32(entry.revisions.length);
  for (const revision of entry.revisions) {
    out.string(revision.revisionId).string(revision.file);
    out.u32(revision.parents.length);
    for (const parent of revision.parents) out.string(parent);
    out.string(revision.contentHash).safeInteger(revision.size);
    out.string(revision.path).string(revision.state).string(revision.origin);
  }
  return out.toBytes();
}
