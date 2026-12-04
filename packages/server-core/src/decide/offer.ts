/**
 * Table K: reconcile offer of content H at canonical key K (FR-069). The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | The path interface rejects the path | `path-rejected` |
 * | 1a | The path interface reports the path outside the vault's synced set | `path-rejected` |
 * | 2 | A live file at K holds H | `already-present` |
 * | 3 | A live file at K exists, and a live conflict copy made from K holds H | `already-present`, naming the copy. The device then takes the server's current content at K |
 * | 4 | A live file at K exists, a retained revision of that file holds H, and the offer does not come from a queued operation | `matched-history` |
 * | 5 | A live file at K exists, or K is an ancestor or descendant of a live file's path | `conflict-copy` |
 * | 6 | No live file is at K, a retained revision once recorded at K holds H, and the offer does not come from a queued operation | `held-local` |
 * | 7 | Otherwise | `committed` as a new file |
 *
 * A live file "at K" is one whose path has K as its canonical key, under any spelling (SP-136).
 *
 * FR-069: a match against history counts only while the server still holds H's bytes, not merely
 * its hash, so rows 4 and 6 need `contentHeld`. Without it the offer falls through to row 5 or 7,
 * and the bytes the device uploads are kept (SP-132).
 *
 * Row 4 counts live revisions only: a delete revision repeats the content of the revision before
 * it, and the device is sent that file's current content. Row 6 also counts the delete revision
 * itself. It is the newest revision of a deleted file, so retention keeps it after the live
 * revisions before it are gone, and it records that the file held H at K when it was deleted. A
 * device that still has those bytes there must not bring the deleted file back as a new one.
 */
import type { ContentHash, PathPolicy, VaultPath } from "@obsidockd/protocol";
import type { File, Revision } from "../ports/index.js";
import { type LiveContent, OUTSIDE_SYNCED_SET } from "./create.js";
import { distinctPaths, nested } from "./paths.js";

/** The reason a `held-local` outcome carries for row 6. */
export const REMOVED_ON_SERVER = "removed-on-server";

export interface OfferFacts {
  readonly path: VaultPath;
  readonly content: ContentHash;
  /** The offer is marked as coming from a queued operation (FR-068). */
  readonly fromQueuedOperation: boolean;
  /** Live files at K under any spelling, or at an ancestor or descendant of the offered path. */
  readonly liveFiles: readonly LiveContent[];
  /** Conflict copies made from K, each with its current content. Only live ones count. */
  readonly copies: readonly LiveContent[];
  /**
   * Retained revisions that hold H: those of the live file at K, and those once recorded at K,
   * delete revisions included. Revisions retention has removed are not listed.
   */
  readonly history: readonly Revision[];
  /** The server still holds H's bytes (`RetentionPort.contentHeld`). */
  readonly contentHeld: boolean;
  readonly paths: PathPolicy;
}

export type OfferDecision =
  | { readonly row: 1; readonly outcome: "path-rejected"; readonly reason: string }
  | { readonly row: "1a"; readonly outcome: "path-rejected"; readonly reason: string }
  | { readonly row: 2; readonly outcome: "already-present"; readonly existing: File }
  | {
      readonly row: 3;
      readonly outcome: "already-present";
      readonly copy: File;
      /** The live file at K, whose current content the device then takes. */
      readonly current: File;
    }
  | {
      readonly row: 4;
      readonly outcome: "matched-history";
      /** The live file at K, whose current content the device then takes. */
      readonly current: File;
      /** The retained revision holding H. Its content is pinned for a further window (FR-069). */
      readonly matched: Revision;
    }
  | {
      readonly row: 5;
      readonly outcome: "conflict-copy";
      /** The live file at K, or null when only a nested path blocks K. */
      readonly original: File | null;
      /** Live paths at an ancestor or descendant of the offered path. */
      readonly nestedPaths: readonly VaultPath[];
    }
  | {
      readonly row: 6;
      readonly outcome: "held-local";
      readonly reason: string;
      readonly matched: Revision;
    }
  | { readonly row: 7; readonly outcome: "committed" };

export function decideOffer(facts: OfferFacts): OfferDecision {
  const { path, paths, content } = facts;
  const checked = paths.check(path);
  if (!checked.ok) return { row: 1, outcome: "path-rejected", reason: checked.reason };
  if (!paths.inSyncedSet(path)) {
    return { row: "1a", outcome: "path-rejected", reason: OUTSIDE_SYNCED_SET };
  }
  const key = paths.canonicalKey(path);
  const live = facts.liveFiles.filter(({ file }) => file.state === "live");
  const atKey = live.find(({ file }) => paths.sameKey(file.path, path));
  if (atKey !== undefined && atKey.contentHash === content) {
    return { row: 2, outcome: "already-present", existing: atKey.file };
  }
  const fromHistory = facts.contentHeld && !facts.fromQueuedOperation;
  if (atKey !== undefined) {
    const copy = facts.copies.find(
      ({ file, contentHash }) =>
        file.state === "live" &&
        file.conflictCopyOf?.canonicalKey === key &&
        contentHash === content,
    );
    if (copy !== undefined) {
      return { row: 3, outcome: "already-present", copy: copy.file, current: atKey.file };
    }
    const matched = facts.history.find(
      (revision) =>
        revision.state === "live" &&
        revision.fileId === atKey.file.fileId &&
        revision.contentHash === content,
    );
    if (fromHistory && matched !== undefined) {
      return { row: 4, outcome: "matched-history", current: atKey.file, matched };
    }
  }
  const nestedPaths = distinctPaths(
    live.filter(({ file }) => nested(paths, file.path, path)).map(({ file }) => file.path),
  );
  if (atKey !== undefined || nestedPaths.length > 0) {
    return { row: 5, outcome: "conflict-copy", original: atKey?.file ?? null, nestedPaths };
  }
  const once = facts.history.find(
    (revision) => revision.canonicalKey === key && revision.contentHash === content,
  );
  if (fromHistory && once !== undefined) {
    return { row: 6, outcome: "held-local", reason: REMOVED_ON_SERVER, matched: once };
  }
  return { row: 7, outcome: "committed" };
}
