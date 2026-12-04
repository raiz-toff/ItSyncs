/** Plain-file steps (rules 6 to 8, 15, 16, 19 and 22, FR-135, FR-137, FR-141, FR-142). */
import {
  type ContentHash,
  type RevisionId,
  toSafeCount,
  toServerTimeMs,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  DiskFindingRecord,
  PendingPlainChange,
  PlainFileResult,
  Revision,
} from "@obsidockd/server-core";
import { type BlobStore, recordBlob } from "./blobs.js";
import { decodeRecord, encodeRecord } from "./codec.js";
import { deriveFindingId, putFinding, storeFinding } from "./commit.js";
import type { JournalDatabase, Write } from "./database.js";
import {
  ContentDamagedError,
  ContentNotHeldError,
  fileErrorCode,
  StoreIoError,
  type StoreProblem,
} from "./errors.js";
import {
  blobName,
  directoryOf,
  plainName,
  STEP_ROOT,
  type StepArea,
  stepArea,
  stepName,
} from "./names.js";
import type { PlainTree } from "./plain-tree.js";
import type { DurableDirectories, StoreIo } from "./storage.js";
import {
  byApplyOrder,
  changeKey,
  changeOf,
  fileOf,
  pathsOf,
  pendingAt,
  pendingOf,
  pendingTouching,
  revisionOf,
  sourcePathOf,
} from "./tables.js";

/** Moments inside a step at which a test lets a user's edit land. */
export interface StepMoments {
  /** Every check passed, and nothing has moved. */
  checked?(change: PendingPlainChange): void;
  /** The old files are aside, and nothing is installed. */
  displaced?(change: PendingPlainChange): void;
}

interface DisplacedFile {
  /** The vault path the bytes belong to. */
  readonly path: VaultPath;
  /** Where the file was: its place in the vault tree, or its temporary name in a group move. */
  readonly original: string;
  readonly inTree: boolean;
  readonly aside: string;
  /** The hashes the step was allowed to displace. */
  readonly allowed: readonly ContentHash[];
}

/**
 * Committed before a step moves a file that is there, so a crash inside the step can be finished or
 * undone. A step that only puts a new file in an empty place moves none: what a crash leaves of it is a
 * temporary file, which the next start removes, or the file in its place, which a repeat finds there.
 */
interface StepInFlight {
  readonly change: PendingPlainChange;
  readonly target: VaultPath | null;
  readonly installHash: ContentHash | null;
  readonly displaced: readonly DisplacedFile[];
  readonly temporary: string | null;
}

/** A file of a later member of the same entry, in this step's way. */
interface Evacuation {
  readonly path: VaultPath;
  readonly from: string;
  readonly to: string;
  readonly allowed: ReadonlySet<ContentHash>;
}

interface StepPlan {
  readonly target: VaultPath | null;
  readonly installHash: ContentHash | null;
  /** The file whose bytes are installed. */
  readonly content: string | null;
  readonly evacuations: readonly Evacuation[];
  readonly displaced: readonly DisplacedFile[];
}

const REFUSED: PlainFileResult = { kind: "failed", cause: "disk-changed" };
const FAILED: PlainFileResult = { kind: "failed", cause: "io" };
const APPLIED: PlainFileResult = { kind: "applied" };

export interface StepParts {
  readonly io: StoreIo;
  readonly directories: DurableDirectories;
  readonly database: JournalDatabase;
  readonly blobs: BlobStore;
  readonly tree: PlainTree;
  readonly nowMs: () => number;
  readonly report: (problem: StoreProblem) => void;
  readonly moments: StepMoments;
}

export class PlainSteps {
  readonly #io: StoreIo;
  readonly #directories: DurableDirectories;
  readonly #database: JournalDatabase;
  readonly #blobs: BlobStore;
  readonly #tree: PlainTree;
  readonly #nowMs: () => number;
  readonly #report: (problem: StoreProblem) => void;
  readonly #moments: StepMoments;
  readonly #unfinished = new Set<string>();

  constructor(parts: StepParts) {
    this.#io = parts.io;
    this.#directories = parts.directories;
    this.#database = parts.database;
    this.#blobs = parts.blobs;
    this.#tree = parts.tree;
    this.#nowMs = parts.nowMs;
    this.#report = parts.report;
    this.#moments = parts.moments;
  }

  /** The changes left unfinished at startup and still pending. */
  get unfinished(): ReadonlySet<string> {
    return this.#unfinished;
  }

  apply(command: PendingPlainChange): PlainFileResult {
    const { read } = this.#database;
    this.#recoverStep(command);
    // Only the durable record counts, so a step cannot widen what it may overwrite (rule 7).
    const change = changeOf(read, command);
    if (change === null) return FAILED;
    if (change.state === "applied") return APPLIED;
    if (this.#earlierChangeTouches(change)) return { kind: "waiting" };
    let result: PlainFileResult;
    try {
      result = this.#run(change);
    } catch (error) {
      if (!isFileProblem(error)) throw error;
      this.#report({
        kind: "plain-file",
        vault: change.vaultId,
        path: change.toPath ?? change.fromPath,
        error,
      });
      result = FAILED;
    }
    if (result.kind === "failed") this.#noteFailure(change, result.cause);
    return result;
  }

  #earlierChangeTouches(change: PendingPlainChange): boolean {
    return pathsOf(change).some((path) =>
      pendingTouching(this.#database.read, change.vaultId, path).some(
        (other) => byApplyOrder(other, change) < 0,
      ),
    );
  }

  /** Records why the attempt failed. The step that applies clears it (data-model 2.14). */
  #noteFailure(change: PendingPlainChange, cause: "io" | "disk-changed"): void {
    const row = this.#database.read.get(
      `SELECT last_result FROM plain_changes
       WHERE vault = ? AND seq = ? AND ordinal = ? AND file = ?`,
      change.vaultId,
      change.seq,
      change.ordinal,
      change.fileId,
    );
    if (row?.last_result === cause) return;
    this.#database.transaction((write) => {
      write.run(
        `UPDATE plain_changes SET last_result = ?
         WHERE vault = ? AND seq = ? AND ordinal = ? AND file = ?`,
        cause,
        change.vaultId,
        change.seq,
        change.ordinal,
        change.fileId,
      );
    });
  }

  #openFindings(vault: VaultId, path: VaultPath): readonly DiskFindingRecord[] {
    return this.#database.read
      .all(
        `SELECT record FROM findings
         WHERE vault = ? AND path = ? AND state IN ('held', 'flagged')`,
        vault,
        path,
      )
      .map((row) => decodeRecord<DiskFindingRecord>(row.record));
  }

  #missingAt(vault: VaultId, path: VaultPath | null): boolean {
    if (path === null) return false;
    return this.#openFindings(vault, path).some((finding) => finding.category === "missing");
  }

  #lastApplied(change: PendingPlainChange): Revision | null {
    const { read } = this.#database;
    const revision = fileOf(read, change.vaultId, change.fileId)?.lastAppliedRevision ?? null;
    return revision === null ? null : revisionOf(read, change.vaultId, revision);
  }

  /** The hashes a change may displace at a path (rule 7). */
  #allowedAt(change: PendingPlainChange, path: VaultPath): Set<ContentHash> {
    const allowed = new Set(change.preservedDiskHashes);
    const applied = this.#lastApplied(change);
    if (applied?.state !== "live" || applied.path !== path) return allowed;
    const held = this.#openFindings(change.vaultId, path).some(({ state }) => state === "held");
    if (!held) allowed.add(applied.contentHash);
    return allowed;
  }

  /** A later member of the same journal entry whose source is at this path. */
  #laterMemberAt(change: PendingPlainChange, path: VaultPath): PendingPlainChange | null {
    const member = pendingAt(this.#database.read, change.vaultId, path).find(
      (other) =>
        other.seq === change.seq && byApplyOrder(other, change) > 0 && sourcePathOf(other) === path,
    );
    return member ?? null;
  }

  #hashOf(name: string): ContentHash | null {
    return this.#io.digest(name)?.hash ?? null;
  }

  /** Whether a step of this change left the file at its temporary name (rule 15). */
  hasMoved(change: PendingPlainChange): boolean {
    return this.#io.kind(stepName("moves", change, 0)) === "file";
  }

  /** Runs one step. Every check happens before anything moves. */
  #run(change: PendingPlainChange): PlainFileResult {
    const vault = change.vaultId;
    const source = sourcePathOf(change);
    const target = change.action === "remove" ? null : change.toPath;
    for (const path of pathsOf(change)) {
      if (this.#tree.staysInside(path)) continue;
      const error = new RangeError("the path leads out of the vault's folder");
      this.#report({ kind: "plain-file", vault, path, error });
      return FAILED;
    }
    if (pathsOf(change).some((path) => !this.#tree.representable(path))) {
      return this.#runWithoutPlainCopy(change);
    }

    const moved = source !== null && this.hasMoved(change);
    const sourceName =
      source === null ? null : moved ? stepName("moves", change, 0) : plainName(vault, source);
    const sourceFound =
      source === null ? "absent" : moved ? "file" : this.#tree.look(vault, source);
    const targetFound = target === null ? "absent" : this.#tree.look(vault, target);
    // A link or a device stands where the step would read or write, so the disk check decides it.
    for (const found of [sourceFound, targetFound]) {
      if (found === "symlink" || found === "other" || found === "blocked") return REFUSED;
    }
    const oneFile =
      source !== null && target !== null && !moved && this.#tree.sameEntry(vault, source, target);
    const sourceHash =
      sourceName !== null && sourceFound === "file" ? this.#hashOf(sourceName) : null;
    const targetHash =
      target !== null && targetFound === "file" && !oneFile
        ? this.#hashOf(plainName(vault, target))
        : null;
    const applied = this.#lastApplied(change);
    const installHash =
      change.action === "remove" ? null : (change.contentHash ?? applied?.contentHash ?? null);

    // The step's end state is already on disk, so a repeat changes nothing (rule 8).
    if (change.action === "remove" && sourceHash === null) return this.#finished(change);
    const settled = targetHash !== null && targetHash === installHash;
    if (
      settled &&
      (sourceHash === null || source === null || !this.#allowedAt(change, source).has(sourceHash))
    ) {
      return this.#finished(change);
    }

    const displaced: Omit<DisplacedFile, "aside">[] = [];
    if (source !== null && sourceName !== null) {
      if (sourceHash === null) {
        if (!this.#missingAt(vault, source) && !this.#missingAt(vault, target)) return REFUSED;
      } else {
        const allowed = this.#allowedAt(change, source);
        if (!allowed.has(sourceHash)) return REFUSED;
        const original = { original: sourceName, inTree: !moved };
        displaced.push({ path: source, ...original, allowed: [...allowed] });
      }
    }

    const evacuations: Evacuation[] = [];
    if (target !== null && !settled) {
      for (const path of this.#occupantsOf(vault, target, targetFound === "file" && !oneFile)) {
        if (path === source) continue;
        if (path === null) return REFUSED;
        const name = plainName(vault, path);
        const hash = this.#hashOf(name);
        if (hash === null) return REFUSED;
        const member = this.#laterMemberAt(change, path);
        const allowed = this.#allowedAt(member ?? change, path);
        if (member === null && path !== target) return REFUSED;
        if (!allowed.has(hash)) return REFUSED;
        if (member !== null) {
          evacuations.push({ path, from: name, to: stepName("moves", member, 0), allowed });
        } else {
          displaced.push({ path, original: name, inTree: true, allowed: [...allowed] });
        }
      }
      if (targetHash === null && source === null && !oneFile) {
        // The journal put a file here and it has gone: only an open `missing` finding allows a write.
        const wasApplied = applied?.state === "live" && applied.path === target;
        if (wasApplied && !this.#missingAt(vault, target)) return REFUSED;
      }
    }

    let content: string | null = null;
    if (target !== null && !settled) {
      content = this.#contentFor(change, installHash, sourceName, sourceHash);
      if (content === null) return FAILED;
    }
    return this.#moveFiles(change, {
      target: settled ? null : target,
      installHash,
      content,
      evacuations,
      displaced: displaced.map((file, index) => ({
        ...file,
        aside: stepName("aside", change, index),
      })),
    });
  }

  /**
   * A step that names a path this system's disk cannot hold, such as `Re: plan.md` on Windows. The
   * file has no plain copy at such a path: its content is whole in the content store, from which
   * every device gets it. So the step does what is left of it on the paths the disk can hold, counts
   * as applied, and the owner is told once, when the file comes to that name. A change that waited
   * for ever would stop the whole vault at the next start.
   */
  #runWithoutPlainCopy(change: PendingPlainChange): PlainFileResult {
    const vault = change.vaultId;
    const source = sourcePathOf(change);
    const target = change.action === "remove" ? null : change.toPath;
    const applied = this.#lastApplied(change);
    const because = target === null ? null : this.#tree.problem(target);
    if (target !== null && because !== null) {
      const there = applied?.state === "live" && applied.path === target;
      // The plain copy at a name the disk can hold goes, as in any move. Its content stays stored.
      if (source !== null && this.#tree.representable(source)) {
        const leaving = this.#run({ ...change, action: "remove", fromPath: source, toPath: null });
        if (leaving.kind !== "applied") return leaving;
      } else {
        this.#finishStep(change);
      }
      if (!there) this.#report({ kind: "name-not-held", vault, path: target, because });
      return APPLIED;
    }
    if (target === null) {
      // A delete of a file that had no plain copy.
      this.#finishStep(change);
      return APPLIED;
    }
    // The file comes from a name the disk could not hold to one it can: its plain copy is written.
    return this.#run({ ...change, action: "write", fromPath: null, toPath: target });
  }

  /**
   * The files a file at the target would replace: one at the target, one above it, or any below it.
   * Null stands for something that is not a file, which no step may touch.
   */
  #occupantsOf(
    vault: VaultId,
    target: VaultPath,
    fileAtTarget: boolean,
  ): readonly (VaultPath | null)[] {
    if (fileAtTarget) return [target];
    const above = this.#tree.fileAbove(vault, target);
    if (above !== null) return [above];
    if (this.#tree.look(vault, target) !== "directory") return [];
    return this.#tree
      .entriesBelow(vault, target)
      .map((entry) => (entry.kind === "file" && entry.exact ? entry.path : null));
  }

  /** The file holding the bytes to install: the blob, or the moved file itself when it has them. */
  #contentFor(
    change: PendingPlainChange,
    installHash: ContentHash | null,
    sourceName: string | null,
    sourceHash: ContentHash | null,
  ): string | null {
    if (installHash === null) return sourceHash === null ? null : sourceName;
    try {
      this.#blobs.check(change.vaultId, installHash);
      return blobName(change.vaultId, installHash);
    } catch (error) {
      const damaged = error instanceof ContentDamagedError || error instanceof ContentNotHeldError;
      if (!damaged) throw error;
      if (sourceHash === installHash) return sourceName;
      this.#report({
        kind: "plain-file",
        vault: change.vaultId,
        path: change.toPath,
        error,
      });
      return null;
    }
  }

  /** Moves the old files aside, checks them, installs the new one and marks the change applied. */
  #moveFiles(change: PendingPlainChange, plan: StepPlan): PlainFileResult {
    const temporary = plan.target === null ? null : stepName("temporary", change, 0);
    const record: StepInFlight = {
      change,
      target: plan.target,
      installHash: plan.installHash,
      displaced: plan.displaced,
      temporary,
    };
    const moves = plan.displaced.length > 0 || plan.evacuations.length > 0;
    if (moves) this.#recordInFlight(record);
    try {
      const done = this.#displaceAndInstall(change, plan, temporary);
      if (!done) {
        this.#abandon(record);
        return REFUSED;
      }
    } catch (error) {
      if (isFileProblem(error)) this.#abandonAfter(record, error);
      throw error;
    }
    this.#finishStep(change);
    for (const file of plan.displaced) quietly(() => this.#removeFile(file.aside));
    const vacated = plan.displaced.filter((file) => file.inTree).map((file) => file.path);
    for (const path of [...vacated, ...plan.evacuations.map((move) => move.path)]) {
      quietly(() => this.#tree.prune(change.vaultId, path));
    }
    return APPLIED;
  }

  #recordInFlight(record: StepInFlight): void {
    const { change } = record;
    this.#database.transaction((write) => {
      write.run(
        `INSERT INTO steps_in_flight (vault, seq, ordinal, file, record) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (vault, seq, ordinal, file) DO UPDATE SET record = excluded.record`,
        change.vaultId,
        change.seq,
        change.ordinal,
        change.fileId,
        encodeRecord(record),
      );
    });
  }

  /** Undoes a step a file call failed in. If even that fails, only a restart may go on (rule M6). */
  #abandonAfter(record: StepInFlight, cause: unknown): void {
    try {
      this.#undoOrFinish(record);
    } catch (error) {
      const code = fileErrorCode(error);
      if (code === null) throw error;
      const failure = new AggregateError([cause, error], "both the step and its undo failed");
      throw new StoreIoError(code, "a plain-file step could not be undone", failure);
    }
  }

  /** Returns false when the disk changed under the step. */
  #displaceAndInstall(
    change: PendingPlainChange,
    plan: StepPlan,
    temporary: string | null,
  ): boolean {
    const vault = change.vaultId;
    if (temporary !== null && plan.content !== null) {
      this.#directories.ensure(directoryOf(temporary));
      const written = this.#io.join([plan.content], temporary);
      if (written === null) return false;
      if (plan.installHash !== null && written.hash !== plan.installHash) {
        throw Object.assign(new Error(`${plan.content} changed while it was copied`), {
          code: "EIO",
        });
      }
      this.#io.flushFile(temporary);
    }

    // Everything was checked. An edit can still land from here until the renames finish.
    this.#moments.checked?.(change);
    for (const file of plan.displaced) {
      this.#moveAway(file.original, file.aside);
      const hash = this.#hashOf(file.aside);
      if (hash === null || !file.allowed.includes(hash)) return false;
    }
    this.#moments.displaced?.(change);
    const { target } = plan;
    const moving = plan.evacuations.some((move) => move.path === target);
    if (target !== null && !moving && this.#tree.look(vault, target) === "file") return false;
    for (const move of plan.evacuations) {
      this.#moveAway(move.from, move.to);
      const hash = this.#hashOf(move.to);
      if (hash !== null && move.allowed.has(hash)) continue;
      const { path, from, to, allowed } = move;
      const file = { path, original: from, inTree: true, aside: to, allowed: [...allowed] };
      this.#restoreDisplaced(change, file);
      return false;
    }
    if (temporary === null || target === null) return true;
    if (this.#tree.fileAbove(vault, target) !== null) return false;
    if (!this.#tree.clearEmptyFolder(vault, target)) return false;
    this.#tree.ensureFolders(vault, target);
    // The last look before the rename, so a file that appeared meanwhile is not replaced (rule 22).
    if (this.#tree.look(vault, target) !== "absent") return false;
    // Nothing ever needs the temporary name, and the start removes it where a crash leaves it behind.
    const name = plainName(vault, target);
    this.#io.rename(temporary, name);
    this.#io.flushDirectory(directoryOf(name));
    return true;
  }

  /** Moves a file out of a step's way. Nothing happens when it has gone meanwhile. */
  #moveAway(from: string, to: string): void {
    if (this.#io.kind(from) !== "file") return;
    this.#directories.ensure(directoryOf(to));
    this.#flushRename(from, to);
  }

  #flushRename(from: string, to: string): void {
    this.#io.rename(from, to);
    // The new name first, so a crash can leave the file at both names but never at neither.
    this.#io.flushDirectory(directoryOf(to));
    if (directoryOf(from) !== directoryOf(to)) this.#io.flushDirectory(directoryOf(from));
  }

  #removeFile(name: string): void {
    if (this.#io.kind(name) !== "file") return;
    this.#io.remove(name);
    this.#io.flushDirectory(directoryOf(name));
  }

  #finished(change: PendingPlainChange): PlainFileResult {
    // The end state may stand on disk unflushed, such as after a crash just before its flush.
    for (const path of pathsOf(change)) this.#tree.flush(change.vaultId, path);
    this.#finishStep(change);
    return APPLIED;
  }

  /** Marks a change applied. Every part lands in one transaction (rule 19). */
  #finishStep(change: PendingPlainChange): void {
    this.#recordFinish(change);
    this.#unfinished.delete(changeKey(change));
  }

  #recordFinish(change: PendingPlainChange): void {
    this.#database.transaction((write) => {
      const key = [change.vaultId, change.seq, change.ordinal, change.fileId] as const;
      write.run(
        `UPDATE plain_changes SET state = 'applied', last_result = NULL
         WHERE vault = ? AND seq = ? AND ordinal = ? AND file = ?`,
        ...key,
      );
      forgetInFlight(write, change);
      const revision = write.get(
        `SELECT revision FROM revisions WHERE vault = ? AND file = ? AND seq <= ?
         ORDER BY ordinal DESC LIMIT 1`,
        change.vaultId,
        change.fileId,
        change.seq,
      );
      if (revision !== undefined) {
        write.run(
          "UPDATE files SET last_applied = ? WHERE vault = ? AND file = ?",
          revision.revision as RevisionId,
          change.vaultId,
          change.fileId,
        );
      }
      for (const path of pathsOf(change)) {
        const rows = write.all(
          `SELECT record FROM findings WHERE vault = ? AND path = ? AND category = 'missing'
             AND state IN ('held', 'flagged')`,
          change.vaultId,
          path,
        );
        for (const row of rows) {
          const finding = decodeRecord<DiskFindingRecord>(row.record);
          storeFinding(write, { ...finding, state: "resolved" });
        }
      }
    });
  }

  /** Puts every displaced file back, or keeps it as a finding when its path is taken (rule 22). */
  #abandon(record: StepInFlight): void {
    for (const file of record.displaced) this.#restoreDisplaced(record.change, file);
    if (record.temporary !== null) this.#removeFile(record.temporary);
    this.#database.transaction((write) => forgetInFlight(write, record.change));
  }

  #restoreDisplaced(change: PendingPlainChange, file: DisplacedFile): void {
    const hash = this.#hashOf(file.aside);
    if (hash === null) return;
    const free = file.inTree ? null : this.#io.kind(file.original) === "absent";
    if (free === true) {
      this.#flushRename(file.aside, file.original);
      return;
    }
    if (free === null && this.#putBack(file.aside, file.original, change.vaultId, file.path)) {
      return;
    }
    if (!file.allowed.includes(hash)) this.#keepAsFinding(change, file, hash);
    this.#removeFile(file.aside);
  }

  /** Moves a file back to its place in the vault tree. Returns false when that place is taken. */
  #putBack(from: string, to: string, vault: VaultId, path: VaultPath): boolean {
    if (this.#io.kind(from) !== "file") return true;
    if (this.#tree.look(vault, path) === "blocked") return false;
    if (this.#tree.fileAbove(vault, path) !== null) return false;
    if (!this.#tree.clearEmptyFolder(vault, path)) return false;
    this.#tree.ensureFolders(vault, path);
    this.#flushRename(from, to);
    return true;
  }

  /** Retains displaced bytes nothing else holds and records them for the owner (FR-142). */
  #keepAsFinding(change: PendingPlainChange, file: DisplacedFile, hash: ContentHash): void {
    const vault = change.vaultId;
    const size = this.#io.size(file.aside) ?? 0;
    this.#blobs.putFile(vault, hash, size, (temporary) => this.#io.join([file.aside], temporary));
    const baseRevision = this.#lastApplied(change)?.revisionId ?? null;
    this.#database.transaction((write) => {
      recordBlob(write, vault, hash, size);
      putFinding(write, {
        findingId: deriveFindingId(vault, file.path, "genuine-edit", hash, 1),
        occurrence: toSafeCount(1),
        vaultId: vault,
        category: "genuine-edit",
        path: file.path,
        fileId: change.fileId,
        contentHash: hash,
        baseRevision,
        unavailableReason: null,
        state: "held",
        foundAt: toServerTimeMs(this.#nowMs()),
      });
    });
  }

  /** Finishes or undoes every step a crash interrupted, before the store serves anything. */
  recover(): void {
    for (const row of this.#database.read.all("SELECT record FROM steps_in_flight")) {
      this.#undoOrFinish(decodeRecord<StepInFlight>(row.record));
    }
    // A record is cleared only after its check passed, so anything left aside has been verified.
    this.#sweep("aside");
    this.#sweep("temporary");
  }

  /** A step an earlier call left in flight is put right before the change is tried again. */
  #recoverStep(change: PendingPlainChange): void {
    const row = this.#database.read.get(
      `SELECT record FROM steps_in_flight
       WHERE vault = ? AND seq = ? AND ordinal = ? AND file = ?`,
      change.vaultId,
      change.seq,
      change.ordinal,
      change.fileId,
    );
    if (row !== undefined) this.#undoOrFinish(decodeRecord<StepInFlight>(row.record));
  }

  #undoOrFinish(record: StepInFlight): void {
    const { target, installHash, change } = record;
    const installed =
      target !== null &&
      installHash !== null &&
      this.#tree.look(change.vaultId, target) === "file" &&
      this.#hashOf(plainName(change.vaultId, target)) === installHash;
    if (installed) {
      // The new file must be there for good before the old one goes.
      this.#tree.flush(change.vaultId, target);
      for (const file of record.displaced) {
        const hash = this.#hashOf(file.aside);
        if (hash === null) continue;
        if (!file.allowed.includes(hash)) this.#keepAsFinding(change, file, hash);
        this.#removeFile(file.aside);
      }
    }
    this.#abandon(record);
  }

  #sweep(area: StepArea): void {
    if (this.#io.kind(STEP_ROOT) !== "directory") return;
    for (const vault of this.#io.list(STEP_ROOT)) {
      const directory = `${STEP_ROOT}/${vault.name}/${area}`;
      if (this.#io.kind(directory) !== "directory") continue;
      for (const entry of this.#io.list(directory)) this.#removeFile(`${directory}/${entry.name}`);
    }
  }

  /** Notes which changes are still pending, which FR-135 calls unfinished at startup. */
  noteUnfinished(): void {
    for (const row of this.#database.read.all("SELECT vault FROM vaults")) {
      for (const change of pendingOf(this.#database.read, row.vault as VaultId)) {
        this.#unfinished.add(changeKey(change));
      }
    }
  }

  /** The bytes steps have moved aside and not yet released. */
  displacedContents(vault: VaultId): readonly Uint8Array[] {
    const area = stepArea("aside", vault);
    if (this.#io.kind(area) !== "directory") return [];
    return this.#io.list(area).flatMap((entry) => {
      const name = `${area}/${entry.name}`;
      return this.#io.readRange(name, 0, this.#io.size(name) ?? 0) ?? [];
    });
  }
}

function forgetInFlight(write: Write, change: PendingPlainChange): void {
  write.run(
    "DELETE FROM steps_in_flight WHERE vault = ? AND seq = ? AND ordinal = ? AND file = ?",
    change.vaultId,
    change.seq,
    change.ordinal,
    change.fileId,
  );
}

/** Runs a cleanup whose failure leaves only something the next start removes. */
function quietly(run: () => void): void {
  try {
    run();
  } catch (error) {
    if (!isFileProblem(error)) throw error;
  }
}

/** A failed file call, which fails the step. Any other error ends the process (rule M6). */
const isFileProblem = (error: unknown): boolean => fileErrorCode(error) !== null;
