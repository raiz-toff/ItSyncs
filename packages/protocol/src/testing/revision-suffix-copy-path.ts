import type { RevisionId, VaultPath } from "../ids.js";
import type { ConflictCopyPathPolicy, PathPolicy } from "../ports/index.js";
import { isCopyPathFree } from "./conformance/conflict-copy-path.js";

export const COPY_PATH_ATTEMPTS = 16;
const ATTEMPTS_IN_ORIGINAL_DIRECTORY = 8;

export interface RevisionSuffixCopyPathOptions {
  /** Reports every candidate as occupied, for the exhausted case of FR-133. */
  readonly allOccupied?: boolean;
}

function directoryOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function directoryForAttempt(original: string, attempt: number): string {
  const start = directoryOf(original);
  if (attempt < ATTEMPTS_IN_ORIGINAL_DIRECTORY) return start;
  if (attempt === COPY_PATH_ATTEMPTS - 1) return "";
  let directory = start;
  for (let climbed = ATTEMPTS_IN_ORIGINAL_DIRECTORY; climbed <= attempt; climbed++) {
    directory = directoryOf(directory);
  }
  return directory;
}

/**
 * The `ConflictCopyPathPolicy` double (table-h-interfaces section 2). It inserts the revision ID,
 * and the attempt number when above 0, before the file extension.
 */
export class RevisionSuffixCopyPath implements ConflictCopyPathPolicy {
  readonly #allOccupied: boolean;

  constructor(options: RevisionSuffixCopyPathOptions = {}) {
    this.#allOccupied = options.allOccupied ?? false;
  }

  candidate(original: VaultPath, copyRevision: RevisionId, attempt: number): VaultPath {
    if (!Number.isInteger(attempt) || attempt < 0 || attempt >= COPY_PATH_ATTEMPTS) {
      throw new RangeError(`conflict-copy attempt ${attempt} is outside 0 to 15`);
    }
    const name = original.slice(original.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    const suffix = attempt === 0 ? copyRevision : `${copyRevision}-${attempt}`;
    const directory = directoryForAttempt(original, attempt);
    const file = `${stem}-${suffix}${extension}`;
    return (directory === "" ? file : `${directory}/${file}`) as VaultPath;
  }

  /** Whether a candidate is free, or never, in the scripted all-occupied mode. */
  isFree(candidate: VaultPath, livePaths: readonly VaultPath[], paths: PathPolicy): boolean {
    return !this.#allOccupied && isCopyPathFree(candidate, livePaths, paths);
  }

  /** The first free candidate, or null when all 16 are occupied (FR-133). */
  firstFree(
    original: VaultPath,
    copyRevision: RevisionId,
    livePaths: readonly VaultPath[],
    paths: PathPolicy,
  ): VaultPath | null {
    for (let attempt = 0; attempt < COPY_PATH_ATTEMPTS; attempt++) {
      const candidate = this.candidate(original, copyRevision, attempt);
      if (this.isFree(candidate, livePaths, paths)) return candidate;
    }
    return null;
  }
}
