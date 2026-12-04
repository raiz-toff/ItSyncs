/**
 * Provisional rules for interfaces whose owning features do not exist yet. Each fails towards
 * keeping content: more conflict copies, more held deletes, nothing removed.
 */
import { randomBytes } from "node:crypto";
import {
  type ContentHash,
  type HoldId,
  holdIdFromBytes,
  type MergePolicy,
  type MergeResult,
  type Seq,
  toSeq,
  type ValidationResult,
  type VaultId,
} from "@obsidockd/protocol";
import type {
  AlertSink,
  DeleteGuardPort,
  DeleteRequest,
  DiskChangeBatch,
  OwnerAlert,
  RetentionPort,
} from "@obsidockd/server-core";
import type {
  GuardedBatch,
  GuardedDelete,
  KeyConversionAlert,
  RuntimeRecords,
} from "@obsidockd/server-store";
import { errorFields, type Logger } from "./log.js";

/** Every file type is opaque, so a merge is always refused and the device sends a conflict copy. */
export class OpaqueMerge implements MergePolicy {
  readonly id = "opaque";

  mergeability(): "mergeable" | "opaque" {
    return "opaque";
  }

  merge(): MergeResult {
    return { kind: "conflict", reason: "opaque-file-type" };
  }

  validate(): ValidationResult {
    return { kind: "rejected", reason: "opaque-file-type" };
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DELETES_PER_DAY = 20;

/** Where the guard's counts and answers are kept. Each call returns once its change is durable. */
export type GuardRecords = Pick<
  RuntimeRecords,
  "guardedDelete" | "addGuardedDelete" | "deletesSince" | "guardedBatch" | "addGuardedBatch"
>;

/** For a server that keeps nothing. */
export class MemoryGuardRecords implements GuardRecords {
  readonly #deletes = new Map<string, GuardedDelete>();
  readonly #batches = new Map<string, GuardedBatch>();

  guardedDelete(name: string): GuardedDelete | null {
    return this.#deletes.get(name) ?? null;
  }

  addGuardedDelete(entry: GuardedDelete): void {
    this.#deletes.set(entry.name, entry);
  }

  deletesSince(vault: VaultId, sinceMs: number): number {
    const all = [...this.#deletes.values()];
    return all.filter((entry) => entry.vault === vault && entry.atMs > sinceMs).length;
  }

  guardedBatch(vault: VaultId, batch: string): GuardedBatch | null {
    return this.#batches.get(JSON.stringify([vault, batch])) ?? null;
  }

  addGuardedBatch(entry: GuardedBatch): void {
    this.#batches.set(JSON.stringify([entry.vault, entry.batch]), entry);
  }
}

type GuardAnswer = { kind: "apply" } | { kind: "hold"; holdId: HoldId };

/**
 * Holds a delete once a vault has seen more than 20 in 24 hours. The count is per vault and not per
 * device, so pairing again gives no fresh allowance. An answer is kept for exactly one delete of one
 * device: the operation ID is the device's to choose, so it alone never names an answer.
 */
export class DailyDeleteGuard implements DeleteGuardPort {
  readonly #nowMs: () => number;
  readonly #records: GuardRecords;
  readonly #perDay: number;

  constructor(
    nowMs: () => number = Date.now,
    records: GuardRecords = new MemoryGuardRecords(),
    perDay: number = DELETES_PER_DAY,
  ) {
    this.#nowMs = nowMs;
    this.#records = records;
    this.#perDay = perDay;
  }

  consult(request: DeleteRequest): GuardAnswer {
    const { vault, device, operationId, file, base } = request;
    const name = JSON.stringify([vault, device, operationId, file, base]);
    const known = this.#records.guardedDelete(name);
    if (known !== null) return answerOf(known.hold);
    const now = this.#nowMs();
    const held = this.#records.deletesSince(vault, now - DAY_MS) >= this.#perDay;
    const hold = held ? holdIdFromBytes(Uint8Array.from(randomBytes(16))) : null;
    this.#records.addGuardedDelete({ name, vault, device, atMs: now, hold });
    return answerOf(hold);
  }

  consultDiskChanges(batch: DiskChangeBatch): { kind: "apply" } | { kind: "hold" } {
    const { vault, batchId, edited, created } = batch;
    const known = this.#records.guardedBatch(vault, batchId);
    if (known !== null) return { kind: known.answer };
    const answer = edited + created > this.#perDay ? "hold" : "apply";
    this.#records.addGuardedBatch({ vault, batch: batchId, answer, edited, created });
    return { kind: answer };
  }
}

function answerOf(hold: HoldId | null): GuardAnswer {
  return hold === null ? { kind: "apply" } : { kind: "hold", holdId: hold };
}

/**
 * Every revision is kept, so the floor never moves. Maintenance only ends abandoned uploads, whose
 * content no revision uses.
 */
export class KeepEverything implements RetentionPort {
  readonly #held: (vault: VaultId, hash: ContentHash) => boolean;
  readonly #sweepUploads: () => void;

  constructor(
    held: (vault: VaultId, hash: ContentHash) => boolean,
    sweepUploads: () => void = () => {},
  ) {
    this.#held = held;
    this.#sweepUploads = sweepUploads;
  }

  floor(): Seq {
    return toSeq(0n);
  }

  contentHeld(vault: VaultId, hash: ContentHash): boolean {
    return this.#held(vault, hash);
  }

  runMaintenance(): void {
    this.#sweepUploads();
  }
}

export type AlertRecords = Pick<RuntimeRecords, "addAlert">;

/** What the server itself noticed, which no alert of the core names. */
export type RuntimeAlert =
  /** The journal was older than what was served, so every device waits for the owner. */
  | { readonly kind: "restore-detected" }
  | {
      readonly kind: "content-damaged" | "content-missing";
      readonly vault: VaultId;
      readonly hash: ContentHash;
    }
  | {
      readonly kind: "upload-refused";
      readonly vault: VaultId;
      readonly device: string;
      readonly reason: string;
    }
  /**
   * A stored name the real path rules refuse, or two files whose names became one name and of which
   * the newer was renamed (spec 004, rule 13). Each carries a whole sentence for the owner.
   */
  | KeyConversionAlert
  /**
   * The disk the server runs on cannot hold a file of this name (a server on Windows and `CON.md`).
   * The file is whole in the content store and syncs. It has no copy among the plain files.
   */
  | {
      readonly kind: "name-not-on-server-disk";
      readonly vault: VaultId;
      readonly path: string;
      readonly message: string;
    }
  /** Two files share a name and the newer could not be renamed yet. The server tries again. */
  | {
      readonly kind: "same-name-waiting";
      readonly vault: VaultId;
      readonly kept: string;
      readonly path: string;
      readonly to: string;
      readonly result: string;
      readonly message: string;
    }
  /** The admin's password was set anew without the one before. No device and no note is touched. */
  | {
      readonly kind: "password-reset";
      readonly cause: "recovery-code" | "server-code" | "passkey";
    }
  /** The authenticator app was turned on, or another one took its place. */
  | { readonly kind: "authenticator-on" | "authenticator-replaced" }
  /** It was turned off: in the page's settings, or by a reset with the server's code. */
  | { readonly kind: "authenticator-off"; readonly cause: "settings" | "server-code" }
  /** A passkey was added, or one was removed: in the page's settings, or by the server's code. */
  | { readonly kind: "passkey-added" }
  | { readonly kind: "passkey-removed"; readonly cause: "settings" | "server-code" }
  /** A passkey's signature was right and its count went back, so a copy of it may exist. */
  | { readonly kind: "passkey-refused" };

/**
 * Every owner alert is a record and a log line. The line never names a path, which is a note's title.
 * The record does, and `itsyncs alerts` shows it.
 */
export class RecordedAlerts implements AlertSink {
  readonly #log: Logger;
  readonly #records: AlertRecords | null;
  readonly #nowMs: () => number;

  constructor(log: Logger, records: AlertRecords | null = null, nowMs: () => number = Date.now) {
    this.#log = log;
    this.#records = records;
    this.#nowMs = nowMs;
  }

  alert(alert: OwnerAlert | RuntimeAlert): void {
    const vault = "vault" in alert ? alert.vault : null;
    const steps = [
      () => this.#records?.addAlert(alert, this.#nowMs()),
      () =>
        this.#log.warn("owner-alert", {
          alert: alert.kind,
          ...(vault === null ? {} : { vault }),
          ...("device" in alert ? { device: alert.device } : {}),
        }),
    ];
    // One of them failing is no reason to lose the other, or to stop the core.
    for (const step of steps) {
      try {
        step();
      } catch (cause) {
        this.#sayFailed(cause);
      }
    }
  }

  #sayFailed(cause: unknown): void {
    try {
      this.#log.error("alert-failed", errorFields(cause));
    } catch {
      // The log itself failed, so there is nowhere left to say it.
    }
  }
}
