/**
 * Disk findings (machine-interface section 4.3 step 5, data-model 2.17, FR-132, FR-139, FR-140).
 *
 * The pure parts every path that records a finding shares: its ID, the ID of a batch offered to
 * the guard, which records are open, and which earlier record a finding repeats.
 */
import {
  base64UrlEncode,
  type ContentHash,
  type FileId,
  type RevisionId,
  type ServerTimeMs,
  sha256,
  sha256ContentHash,
  toSafeCount,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  DiskFinding,
  DiskFindingCategory,
  DiskFindingRecord,
  File,
  FindingId,
} from "./ports/index.js";

const SEPARATOR = "\u0000";

/** The record ID of data-model 2.17: the SHA-256 of the vault, path, category, hash and occurrence. */
export function deriveFindingId(
  vault: VaultId,
  path: VaultPath,
  category: DiskFindingCategory,
  hash: ContentHash | null,
  occurrence: number,
): FindingId {
  const text = [vault, path, category, hash ?? "", occurrence].join(SEPARATOR);
  return base64UrlEncode(sha256(utf8Encode(text))) as FindingId;
}

/** The batch ID `consult-disk-guard` is idempotent on: the SHA-256 of the sorted finding IDs (FR-132). */
export function diskBatchId(findingIds: readonly FindingId[]): string {
  const sorted = [...findingIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return base64UrlEncode(sha256(utf8Encode(sorted.join(SEPARATOR))));
}

/** The hash of a file emptied on disk, so "Use the disk version" can commit the empty content. */
export const EMPTY_CONTENT_HASH: ContentHash = sha256ContentHash(new Uint8Array(0));

/** Only `genuine-edit` and `new-file` can create a revision on their own (FR-132). */
export function createsRevision(finding: DiskFinding): boolean {
  return finding.category === "genuine-edit" || finding.category === "new-file";
}

/** `held` waits for the owner and `flagged` is listed for the owner. Both are open. */
export function isOpenRecord(record: DiskFindingRecord): boolean {
  return record.state === "held" || record.state === "flagged";
}

/** The content a finding found on disk, when it could be read. */
export function hashOfFinding(finding: DiskFinding): ContentHash | null {
  switch (finding.category) {
    case "genuine-edit":
    case "new-file":
    case "restored-old-copy":
      return finding.hash;
    case "emptied":
      return EMPTY_CONTENT_HASH;
    default:
      return null;
  }
}

export function fileOfFinding(finding: DiskFinding): FileId | null {
  return "file" in finding ? finding.file : null;
}

/** Records the same difference: one vault, path, category and content. */
function sameDifference(record: DiskFindingRecord, vault: VaultId, finding: DiskFinding): boolean {
  return (
    record.vaultId === vault &&
    record.path === finding.path &&
    record.category === finding.category &&
    record.contentHash === hashOfFinding(finding)
  );
}

/** The open record this finding repeats, which it must not record a second time (rule 20). */
export function openRecordOf(
  records: readonly DiskFindingRecord[],
  vault: VaultId,
  finding: DiskFinding,
): DiskFindingRecord | null {
  return records.find((r) => isOpenRecord(r) && sameDifference(r, vault, finding)) ?? null;
}

/** The record a new finding makes: the next occurrence after every ended record of the same difference. */
export function newRecord(
  records: readonly DiskFindingRecord[],
  vault: VaultId,
  finding: DiskFinding,
  fields: {
    readonly state: DiskFindingRecord["state"];
    readonly baseRevision: RevisionId | null;
    readonly foundAt: ServerTimeMs;
  },
): DiskFindingRecord {
  const hash = hashOfFinding(finding);
  const earlier = records.filter((r) => sameDifference(r, vault, finding));
  const occurrence = Math.max(0, ...earlier.map((r) => r.occurrence)) + 1;
  return {
    findingId: deriveFindingId(vault, finding.path, finding.category, hash, occurrence),
    occurrence: toSafeCount(occurrence),
    vaultId: vault,
    category: finding.category,
    path: finding.path,
    fileId: fileOfFinding(finding),
    contentHash: hash,
    baseRevision: fields.baseRevision,
    unavailableReason: null,
    state: fields.state,
    foundAt: fields.foundAt,
  };
}

/** The last revision written to the path the finding names, which a disk revision uses as its base (FR-038). */
export function baseOfFinding(finding: DiskFinding, files: readonly File[]): RevisionId | null {
  const file = fileOfFinding(finding);
  if (file === null) return null;
  return files.find((known) => known.fileId === file)?.lastAppliedRevision ?? null;
}

/** Why "Use the disk version" can never use a finding of this category (FR-139). */
export function unusableReason(category: DiskFindingCategory): string | null {
  switch (category) {
    case "missing":
      return "file-missing";
    case "unreadable":
      return "file-unreadable";
    case "symlink":
      return "symbolic-link";
    case "canonical-collision":
      return "canonical-collision";
    default:
      return null;
  }
}

/** Why a finding's recorded content cannot be used: the vault no longer holds it (FR-139). */
export const CONTENT_UNAVAILABLE = "content-unavailable";
