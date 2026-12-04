/**
 * The history-check chain (data-model section 1.3, FR-010).
 *
 * ```text
 * check(n) = SHA-256("obsidockd/v1/chain" || check(n-1) || u64be(seq) || entryDigest)
 * check(0) = SHA-256("obsidockd/v1/genesis" || vaultId)
 * ```
 *
 * Labels are written as canonical strings (a 4-byte big-endian length, then UTF-8), as
 * `genesisCheck` in `protocol` writes its label. `check(n-1)` is its 32 raw bytes.
 */
import {
  ByteWriter,
  base64UrlDecode,
  canonicalJournalEntry,
  canonicalU64,
  genesisCheck,
  type HistoryCheck,
  historyCheckFromBytes,
  type JournalEntry,
  type Seq,
  sha256,
  type VaultId,
} from "@obsidockd/protocol";

export const CHAIN_LABEL = "obsidockd/v1/chain";

/** `check(0)`, the history check of a vault before its first entry. */
export function genesis(vault: VaultId): HistoryCheck {
  return genesisCheck(vault);
}

/**
 * `entryDigest`: the SHA-256 of the canonical encoding of the whole entry, including every revision
 * it carries. The sequence and the epoch are not part of it.
 */
export function entryDigest(entry: JournalEntry): Uint8Array {
  return sha256(canonicalJournalEntry(entry));
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** One link of the chain. Throws `RangeError` for a malformed previous check or digest. */
export function chainCheck(previous: HistoryCheck, seq: Seq, digest: Uint8Array): HistoryCheck {
  const before = base64UrlDecode(previous);
  if (before === null || before.length !== 32) throw new RangeError("a history check is 32 bytes");
  if (digest.length !== 32) throw new RangeError("an entry digest is 32 bytes");
  const label = new ByteWriter().string(CHAIN_LABEL).toBytes();
  return historyCheckFromBytes(sha256(concat([label, before, canonicalU64(seq), digest])));
}

/** The history check at `entry.seq`, given the check of the entry before it. */
export function nextCheck(previous: HistoryCheck, entry: JournalEntry): HistoryCheck {
  return chainCheck(previous, entry.seq, entryDigest(entry));
}
