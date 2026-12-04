/** A small vault for the whole-vault restore and undo tests (machine-interface section 4.7). */
import assert from "node:assert/strict";
import {
  type ContentHash,
  type FileId,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  type Seq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { ActionResult } from "#src/effects.js";
import type { OwnerActionKind } from "#src/machine.js";
import type {
  CommitTransaction,
  File,
  Revision,
  UndoPoint,
  VaultRestoreJob,
} from "#src/ports/index.js";
import { jobOperationId, undoCopyOperationId } from "#src/vault-restore.js";
import { type Device, Harness } from "./harness.js";
import { answersTo, facts, hashOf, journal } from "./lane.js";
import { createOp, E1, editOp, opId, VAULT } from "./requests.js";

export const text = (value: string) => utf8Encode(value);
export const contentOf = (value: string): ContentHash => hashOf(text(value));

let correlations = 0;

export class World {
  readonly h: Harness;
  readonly a: Device;
  readonly b: Device;
  #ops = 0;

  constructor() {
    this.h = new Harness().start();
    this.a = this.h.device();
    this.b = this.h.device("device-b");
  }

  nextOp(): OperationId {
    this.#ops++;
    return opId(this.#ops);
  }

  push(op: Operation, device: Device = this.a): OperationResult {
    const results = device.push([op]).results;
    assert.equal(results.length, 1);
    return results[0] as OperationResult;
  }

  create(path: string, value: string): FileId {
    const result = this.push(createOp(this.nextOp(), path, this.h.hold(text(value)), value.length));
    assert.equal(result.outcome, "committed", `create ${path}: ${result.outcome}`);
    return result.file as FileId;
  }

  edit(file: FileId, value: string, device: Device = this.a): OperationResult {
    const op = editOp(
      this.nextOp(),
      file,
      this.latest(file),
      this.h.hold(text(value)),
      value.length,
    );
    return this.push(op, device);
  }

  move(file: FileId, toPath: string): OperationResult {
    return this.push({
      operationId: this.nextOp(),
      envelope: null,
      kind: "move",
      file,
      base: { revision: this.latest(file), epoch: E1 },
      toPath: toPath as VaultPath,
    } as Operation);
  }

  remove(file: FileId): OperationResult {
    return this.push({
      operationId: this.nextOp(),
      envelope: null,
      kind: "delete",
      file,
      base: { revision: this.latest(file), epoch: E1 },
      movedOutOfSyncedSet: false,
    } as Operation);
  }

  file(file: FileId): File {
    const record = facts(this.h, { file }).file;
    assert.ok(record !== null, `file ${file} is known`);
    return record;
  }

  latest(file: FileId): RevisionId {
    return this.file(file).latestRevision;
  }

  revision(id: RevisionId): Revision {
    const found = facts(this.h, { revisions: [id] }).revisions[0];
    assert.ok(found !== undefined);
    return found;
  }

  /** The file's current content hash, path and state. */
  now(file: FileId): { hash: ContentHash; path: VaultPath; state: string } {
    const latest = this.revision(this.latest(file));
    return { hash: latest.contentHash, path: latest.path, state: latest.state };
  }

  head(): Seq {
    return this.h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT)?.head as Seq;
  }

  /** `head`: for `restore-vault`, the head the owner saw when choosing (FR-126). */
  owner(action: OwnerActionKind, target: string | null, head?: Seq | null): ActionResult {
    const correlation = `vault-job-${++correlations}`;
    this.h.step({
      kind: "owner-action",
      correlation,
      action: { action, vault: VAULT, target, ...(head === undefined ? {} : { head }) },
    });
    this.h.pump();
    const answers = answersTo(this.h, correlation);
    assert.equal(answers.length, 1, "one answer per owner action");
    return answers[0] as ActionResult;
  }

  /** Restores to `seq`. The owner saw `seen`, or the head now when none is given (FR-126). */
  restoreTo(seq: Seq, seen: Seq | null = this.head()): ActionResult {
    return this.owner("restore-vault", `${seq}`, seen);
  }

  jobs(): readonly VaultRestoreJob[] {
    return facts(this.h, { restoreJobs: true }).restoreJobs ?? [];
  }

  job(kind: VaultRestoreJob["kind"]): VaultRestoreJob {
    const found = this.jobs().filter((j) => j.kind === kind);
    assert.equal(found.length, 1, `one ${kind} job`);
    return found[0] as VaultRestoreJob;
  }

  undoPoints(): readonly UndoPoint[] {
    return facts(this.h, { restoreJobs: true }).undoPoints ?? [];
  }

  /** Every revision of the vault carrying one of the job's per-file operation IDs, for these files. */
  jobRevisions(job: VaultRestoreJob, files: readonly FileId[]): Revision[] {
    const ids = files.map((file) => jobOperationId(job.jobId, file));
    return [...(facts(this.h, { operationRevisions: ids }).operationRevisions ?? [])];
  }

  undoCopies(job: VaultRestoreJob, files: readonly FileId[]): Revision[] {
    const ids = files.map((file) => undoCopyOperationId(job.jobId, file));
    return [...(facts(this.h, { operationRevisions: ids }).operationRevisions ?? [])];
  }

  listed(job: VaultRestoreJob): { fileId: string; reason: string }[] {
    return job.listed.map((l) => ({ fileId: l.fileId, reason: l.reason }));
  }

  deletes(): number {
    return journal(this.h).filter((entry) => entry.kind === "delete").length;
  }
}

/** Thrown from a hook to stand for a crash: the commit it interrupts never reaches the store. */
export class Crash extends Error {}

/**
 * Crashes the server just before the commit `which` picks reaches the store, then restarts it.
 * `run` starts the work that will reach that commit.
 */
export function crashBefore(
  w: World,
  which: (transaction: CommitTransaction, index: number) => boolean,
  run: () => void,
): void {
  let index = 0;
  const original = w.h.perform.bind(w.h);
  let armed = true;
  w.h.perform = (effect) => {
    if (armed && effect.kind === "commit" && which(effect.transaction, index++)) {
      armed = false;
      throw new Crash("crash");
    }
    return original(effect);
  };
  try {
    run();
    assert.fail("the crash point was never reached");
  } catch (error) {
    if (!(error instanceof Crash)) throw error;
  } finally {
    w.h.perform = original;
  }
  w.h.restart();
}
