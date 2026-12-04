import { createHash } from "node:crypto";
import type { ContentHash, VaultId, VaultPath } from "@obsidockd/protocol";
import type { PendingPlainChange } from "@obsidockd/server-core";
import { platformProblem } from "@obsidockd/sync-rules";

/** The journal area. SQLite's file is in it, so it is a real directory and not on the storage layer. */
export const JOURNAL_AREA = "db";
export const VAULT_AREA = "vaults";
export const BLOB_AREA = "blobs";

/** Holds every vault's step areas: beside the vault trees, outside each of them. */
export const STEP_ROOT = `${VAULT_AREA}/.obsidockd-tmp`;
export const BLOB_TEMPORARY = `${BLOB_AREA}/.tmp`;
export const UPLOAD_AREA = `${BLOB_AREA}/uploads`;

const PLAIN_NAME = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const WINDOWS_FORBIDDEN = /[<>:"|?*\\]/;
const LONGEST_SPELLED_NAME = 100;

/**
 * The directory name of an identifier with no format of its own. A simple one is used as it is, so
 * the owner can read it. Any other is spelled in hex, so no identifier can name a path, and two that
 * differ only in case stay apart on every file system.
 */
export function directoryNameOf(identifier: string): string {
  const simple = PLAIN_NAME.test(identifier) && !WINDOWS_RESERVED.test(identifier);
  if (simple && identifier !== "uploads") return identifier;
  const spelled = Buffer.from(identifier, "utf8").toString("hex");
  if (spelled.length <= LONGEST_SPELLED_NAME) return `~${spelled}`;
  return `~~${createHash("sha256").update(identifier, "utf8").digest("hex")}`;
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 32) return true;
  return false;
}

/** What Windows cannot hold as a name. Its limit on the length of a path does not bind the server. */
const NAME_REASONS = ["forbidden-character", "reserved-name", "trailing-dot", "trailing-space"];

/**
 * Why this system cannot hold a file at the path under exactly that name, as one sentence for the
 * owner, or null when it can. The server's own disk is a platform too (spec 004, rules 6 and 7): a
 * server on Windows cannot hold `Re: plan.md`, `CON.md` or `note.` as a plain file. Such a file
 * stays whole in the content store and syncs as any other.
 */
export function diskProblem(path: VaultPath, platform: string = process.platform): string | null {
  if (representable(path, platform)) {
    if (platform !== "win32") return null;
    // The complete table of the path rules: every device name of Windows, with any ending.
    const found = platformProblem(path, "windows", { longPaths: true });
    return found !== null && NAME_REASONS.includes(found.reason) ? found.because : null;
  }
  const found = platform === "win32" ? platformProblem(path, "windows", { longPaths: true }) : null;
  if (found !== null && NAME_REASONS.includes(found.reason)) return found.because;
  return `${JSON.stringify(path)} cannot exist as a file on the server's disk.`;
}

/**
 * Whether the path names a place inside the vault's folder on every system. A path that does not is
 * no path of a vault at all, and nothing is ever read or written for it.
 */
export function staysInside(path: VaultPath): boolean {
  if (path.includes("\u0000") || /\p{Surrogate}/u.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** Whether this system can hold a file at the path, inside the vault, under exactly that name. */
export function representable(path: VaultPath, platform: string = process.platform): boolean {
  if (!staysInside(path)) return false;
  return path.split("/").every((part) => {
    if (platform !== "win32") return true;
    return !(
      WINDOWS_FORBIDDEN.test(part) ||
      WINDOWS_RESERVED.test(part) ||
      hasControlCharacter(part) ||
      part.endsWith(".") ||
      part.endsWith(" ")
    );
  });
}

export const vaultRoot = (vault: VaultId): string => `${VAULT_AREA}/${directoryNameOf(vault)}`;

export const plainName = (vault: VaultId, path: VaultPath): string => `${vaultRoot(vault)}/${path}`;

export type StepArea = "aside" | "temporary" | "moves";

/** Where a step keeps files of this vault: outside every vault tree, on the same file system. */
export const stepArea = (area: StepArea, vault: VaultId): string =>
  `${STEP_ROOT}/${directoryNameOf(vault)}/${area}`;

export function stepName(area: StepArea, change: PendingPlainChange, index: number): string {
  const name = `${change.seq}-${change.ordinal}-${directoryNameOf(change.fileId)}-${index}`;
  return `${stepArea(area, change.vaultId)}/${name}`;
}

export const blobRoot = (vault: VaultId): string => `${BLOB_AREA}/${directoryNameOf(vault)}`;

const CONTENT_HASH = /^sha256:([0-9a-f]{64})$/;

export function blobName(vault: VaultId, hash: ContentHash): string {
  const digest = CONTENT_HASH.exec(hash)?.[1];
  if (digest === undefined) throw new RangeError("a content hash is sha256 in lower-case hex");
  return `${blobRoot(vault)}/sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`;
}

/** The four values one upload session belongs to (FR-098). */
export interface UploadKey {
  readonly vault: VaultId;
  readonly device: string;
  readonly hash: ContentHash;
  readonly epoch: string;
}

export function uploadDirectory(key: UploadKey): string {
  const session = createHash("sha256")
    .update([key.device, key.hash, key.epoch].join("\u0000"), "utf8")
    .digest("hex");
  return `${UPLOAD_AREA}/${directoryNameOf(key.vault)}/${session}`;
}

export function directoryOf(name: string): string {
  return name.split("/").slice(0, -1).join("/");
}

/** Every proper ancestor of a path, outermost first. */
export function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
    out.push(path.slice(0, at));
  }
  return out;
}

/** How names compare where a file system ignores case or Unicode form. */
export const foldedName = (path: string): string => path.normalize("NFC").toLowerCase();
