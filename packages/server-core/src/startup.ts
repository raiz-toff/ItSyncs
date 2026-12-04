/**
 * Startup (machine-interface section 4.3, FR-027, FR-115, FR-135).
 *
 * 1. `load-boot`.
 * 2. `startup-check`. A hold enters `held`, with no plain-file write. A journal behind the
 *    evidence commits a new epoch with cause `restore-detected`, suspends tokens and sets
 *    `evidenceAcceptPending` in one transaction, then runs `accept-journal`, then commits the flag
 *    cleared (FR-077, FR-082, FR-083). When `load-boot` reports the flag still set, a crash came
 *    between those steps: `accept-journal` and the clearing commit run before `startup-check`, so
 *    no second epoch is assigned (FR-078). A durable `wrong-volume` hold that `startup-check` no
 *    longer reports, because the owner adopted the volume, is cleared by one commit before the
 *    report is decided, so a journal behind the evidence still gets its new epoch (FR-131).
 *    2a. A replaced secret commits a new epoch with cause `secret-lost`, sets `secretReplaced` and
 *    increases `secretGeneration`, in one transaction, before any response, even under a hold.
 *    When step 2 also needs a new epoch, that one transaction does both (FR-010, FR-116).
 * 3. `read-pending`, then one `apply-plain-file` per pending change of each vault, in order. A
 *    step that fails stays pending and alerts the owner, and the timer retries it. The store keeps
 *    that vault closed with `sync-unavailable` naming `plain-file-pending` while other vaults
 *    serve (FR-135), unless the step failed with `disk-changed`.
 * 4. One `commit` per vault moves `nextSeq` forward by a fresh gap (FR-115). A gap past the
 *    largest sequence holds sync with `sequence-exhausted` (rule N6).
 * 5. `disk-check` for every vault, in vault order. The findings that would create revisions are
 *    offered to `consult-disk-guard` as one batch. When it answers apply, each one enters the
 *    FR-038 pipeline and is committed. Otherwise `store-content` retains their bytes and they are
 *    recorded `held` on their `baseRevision`, and the owner is alerted. Every other category is
 *    recorded `flagged` with no revision. The same commit ends each open record whose difference
 *    is gone, and for a restored old copy preserves the found hash and adds the change that puts
 *    it back when the path has none, then `apply-plain-file` puts it back (FR-132, FR-139,
 *    FR-140). See `DiskRun` in `server-origin.ts`.
 * 6. Accept requests.
 */
import { type EpochId, epochIdFromBytes, toSafeCount, type VaultId } from "@obsidockd/protocol";
import { type NotImplemented, notImplemented, type PlannedServerEffect } from "./effects.js";
import { advanceForRestart, drawRestartGap } from "./journal/sequence.js";
import type { StepContext } from "./pipeline.js";
import { isPlainFileResult, onPlainResult, type PlainRun, startPlainRun } from "./plain-files.js";
import type {
  BootFacts,
  CommitTransaction,
  EpochCause,
  EpochRecord,
  PendingPlainChange,
  ServedState,
  ServerMeta,
  StartupReport,
  SyncHoldReason,
  Vault,
} from "./ports/index.js";
import { advanceDiskRun, type DiskRun, isDiskFindings, startDiskRun } from "./server-origin.js";
import { beginHold } from "./sync-hold.js";

interface Boot {
  readonly epoch: EpochId;
  readonly meta: ServerMeta;
  readonly vaults: readonly Vault[];
  /** Every epoch on record, so a new one is never one already used (FR-077). */
  readonly epochs: readonly EpochRecord[];
  /** `replaced` until the step 2a commit records the new secret's generation. */
  readonly secret: BootFacts["secretStatus"];
  /** The vaults with an unfinished restore or undo job, which resume once serving (step 6). */
  readonly resume?: readonly VaultId[];
}

/** What follows the commit of a new epoch. */
export type AfterEpoch =
  /** A detected restore: `accept-journal`, then the flag cleared, then step 3. */
  | { readonly kind: "accept" }
  /** Only the secret was replaced: step 3. */
  | { readonly kind: "continue" }
  /** A hold was reported: the server enters it, now under the new epoch. */
  | { readonly kind: "held"; readonly reason: SyncHoldReason };

export type StartupJob =
  | { readonly job: "startup"; readonly stage: "load-boot" }
  | { readonly job: "startup"; readonly stage: "startup-check"; readonly boot: Boot }
  | {
      readonly job: "startup";
      readonly stage: "new-epoch";
      readonly boot: Boot;
      readonly after: AfterEpoch;
    }
  | {
      readonly job: "startup";
      readonly stage: "accepting";
      readonly boot: Boot;
      /** Where startup goes once the flag is cleared: the storage check, or step 3. */
      readonly next: "startup-check" | "pending";
    }
  | {
      readonly job: "startup";
      readonly stage: "volume-adopted";
      readonly boot: Boot;
      /** What `startup-check` reported, decided once the durable hold is cleared. */
      readonly report: Exclude<StartupReport, { kind: "hold" }>;
    }
  | {
      readonly job: "startup";
      readonly stage: "read-pending";
      readonly boot: Boot;
      readonly vault: number;
      readonly retry: boolean;
    }
  | {
      readonly job: "startup";
      readonly stage: "applying";
      readonly boot: Boot;
      readonly vault: number;
      readonly run: PlainRun;
      readonly retry: boolean;
    }
  | {
      readonly job: "startup";
      readonly stage: "gap";
      readonly boot: Boot;
      readonly vault: number;
      readonly retry: boolean;
    }
  | {
      readonly job: "startup";
      readonly stage: "disk";
      readonly boot: Boot;
      readonly vault: number;
      readonly retry: boolean;
      /** Null while `disk-check` runs. */
      readonly run: DiskRun | null;
    }
  | { readonly job: "startup"; readonly stage: "holding"; readonly boot: Boot };

/** How startup ended, when it has. */
export type StartupEnd =
  | {
      readonly kind: "serving";
      readonly epoch: EpochId;
      readonly vaults: readonly VaultId[];
      readonly retry: boolean;
      /** Vaults whose unfinished restore or undo job resumes in the lane (step 6, section 4.7). */
      readonly resume?: readonly VaultId[];
    }
  | { readonly kind: "held"; readonly epoch: EpochId; readonly reason: SyncHoldReason }
  | { readonly kind: "blocked"; readonly detail: NotImplemented };

export interface StartupAdvance {
  readonly job: StartupJob | null;
  readonly plan: readonly PlannedServerEffect[];
  readonly end?: StartupEnd;
  /** A later step that this startup skipped, reported as the step's note. */
  readonly skipped?: NotImplemented;
}

export function beginStartup(): StartupAdvance {
  return { job: { job: "startup", stage: "load-boot" }, plan: [{ kind: "load-boot" }] };
}

function isBootFacts(value: unknown): value is BootFacts {
  if (typeof value !== "object" || value === null) return false;
  const boot = value as Partial<BootFacts>;
  const meta = boot.meta as Partial<ServerMeta> | undefined;
  return (
    (boot.secretStatus === "current" || boot.secretStatus === "replaced") &&
    typeof meta === "object" &&
    meta !== null &&
    typeof meta.currentEpoch === "string" &&
    typeof meta.evidenceAcceptPending === "boolean" &&
    typeof meta.secretReplaced === "boolean" &&
    typeof meta.secretGeneration === "number" &&
    (meta.syncHold === null ||
      (typeof meta.syncHold === "object" && typeof meta.syncHold?.reason === "string")) &&
    Array.isArray(boot.vaults) &&
    Array.isArray(boot.epochs)
  );
}

function isStartupReport(value: unknown): value is StartupReport {
  const report = value as { kind?: unknown; reason?: unknown } | null;
  if (typeof report !== "object" || report === null) return false;
  if (report.kind === "hold") return typeof report.reason === "string";
  return report.kind === "ok" || report.kind === "journal-behind";
}

/** Results this job reads must have the right shape, or the lane stops rather than guess (M7). */
export function isReadableStartupResult(effect: string, value: unknown): boolean {
  if (effect === "load-boot") return isBootFacts(value);
  if (effect === "startup-check") return isStartupReport(value);
  if (effect === "read-pending") return Array.isArray(value);
  if (effect === "apply-plain-file") return isPlainFileResult(value);
  if (effect === "disk-check") return isDiskFindings(value);
  return true;
}

function blocked(detail: NotImplemented): StartupAdvance {
  return { job: null, plan: [], end: { kind: "blocked", detail } };
}

export function advanceStartup(
  job: StartupJob,
  effect: string,
  value: unknown,
  ctx: StepContext,
): StartupAdvance {
  switch (job.stage) {
    case "load-boot": {
      if (effect !== "load-boot" || !isBootFacts(value)) return { job, plan: [] };
      const boot: Boot = {
        epoch: value.meta.currentEpoch,
        meta: value.meta,
        vaults: value.vaults,
        epochs: value.epochs,
        secret: value.secretStatus,
        ...resumeOf(value),
      };
      // A crash came after a new epoch and before its journal was accepted (FR-078).
      if (value.meta.evidenceAcceptPending) return acceptJournal(boot, "startup-check");
      return storageCheck(boot);
    }
    case "startup-check": {
      if (effect !== "startup-check" || !isStartupReport(value)) return { job, plan: [] };
      const { boot } = job;
      if (value.kind === "hold") return enterHold(boot, value.reason, ctx);
      // The owner adopted the volume, so the check no longer reports it: one commit clears the
      // durable hold before steps 3 to 5, and the report is then decided as usual (FR-131).
      if (boot.meta.syncHold?.reason === "wrong-volume") return clearVolumeHold(boot, value);
      // A durable hold stays until the commit that clears it, so it can never lapse by itself.
      if (boot.meta.syncHold !== null) return enterHold(boot, boot.meta.syncHold.reason, ctx);
      return afterCheck(boot, value, ctx);
    }
    case "volume-adopted": {
      if (effect !== "commit") return { job, plan: [] };
      if (value === null || typeof value !== "object") return beginStartup();
      return afterCheck(job.boot, job.report, ctx);
    }
    case "new-epoch": {
      if (effect !== "commit") return { job, plan: [] };
      // Nothing else runs during startup, so a failed precondition means the store moved under
      // us: start again from load-boot, which repeats no durable step's effect.
      if (value === null || typeof value !== "object") return beginStartup();
      const { boot, after } = job;
      if (after.kind === "accept") return acceptJournal(boot, "pending");
      if (after.kind === "held") return held(boot, after.reason);
      return nextVaultPending(boot, 0, false, [], ctx);
    }
    case "accepting": {
      if (effect !== "commit") return { job, plan: [] };
      if (value === null || typeof value !== "object") return beginStartup();
      if (job.next === "startup-check") return storageCheck(job.boot);
      return nextVaultPending(job.boot, 0, false, [], ctx);
    }
    case "read-pending": {
      if (effect !== "read-pending" || !Array.isArray(value)) return { job, plan: [] };
      const started = startPlainRun(value as PendingPlainChange[], true);
      if (started === null) return nextVaultPending(job.boot, job.vault + 1, job.retry, [], ctx);
      return {
        job: { ...job, stage: "applying", run: started.run },
        plan: started.plan,
      };
    }
    case "applying": {
      if (effect !== "apply-plain-file" || !isPlainFileResult(value)) return { job, plan: [] };
      const step = onPlainResult(job.run, value);
      if (step.run !== null) return { job: { ...job, run: step.run }, plan: step.plan };
      return nextVaultPending(job.boot, job.vault + 1, job.retry || step.retry, step.plan, ctx);
    }
    case "gap": {
      if (effect !== "commit") return { job, plan: [] };
      // Nothing else runs during startup, so a failed precondition means the store moved under
      // us: start again from load-boot, which repeats no durable step's effect.
      if (value !== null && typeof value === "object")
        return nextVaultGap(job.boot, job.vault + 1, job.retry, ctx);
      return beginStartup();
    }
    case "disk": {
      if (job.run === null) {
        if (effect !== "disk-check" || !isDiskFindings(value)) return { job, plan: [] };
        const vault = job.boot.vaults[job.vault] as Vault;
        const started = startDiskRun(vault.vaultId, job.boot.epoch, "vault", value, ctx);
        return diskStep(job, started.run, started.plan, started.retry, ctx);
      }
      const step = advanceDiskRun(job.run, effect, value, ctx);
      return diskStep(job, step.run, step.plan, step.retry, ctx);
    }
    case "holding":
      return {
        job: null,
        plan: [],
        end: { kind: "held", epoch: job.boot.epoch, reason: "sequence-exhausted" },
      };
    default:
      return job satisfies never;
  }
}

function held(boot: Boot, reason: SyncHoldReason): StartupAdvance {
  return { job: null, plan: [], end: { kind: "held", epoch: boot.epoch, reason } };
}

/** Step 2 once no hold is in force: a new epoch when one is needed, else step 3. */
function afterCheck(
  boot: Boot,
  report: Exclude<StartupReport, { kind: "hold" }>,
  ctx: StepContext,
): StartupAdvance {
  if (report.kind === "journal-behind") return newEpoch(boot, { kind: "accept" }, ctx);
  if (boot.secret === "replaced") return newEpoch(boot, { kind: "continue" }, ctx);
  return nextVaultPending(boot, 0, false, [], ctx);
}

/** One commit ends a durable `wrong-volume` hold that `startup-check` no longer reports. */
function clearVolumeHold(
  boot: Boot,
  report: Exclude<StartupReport, { kind: "hold" }>,
): StartupAdvance {
  const meta: ServerMeta = { ...boot.meta, syncHold: null };
  const transaction = serverCommit(boot.vaults, { meta });
  if (transaction === null) return blocked(notImplemented("epoch-without-vault"));
  return {
    job: { job: "startup", stage: "volume-adopted", boot: { ...boot, meta }, report },
    plan: [{ kind: "commit", transaction }],
  };
}

function storageCheck(boot: Boot): StartupAdvance {
  return {
    job: { job: "startup", stage: "startup-check", boot },
    plan: [{ kind: "startup-check" }],
  };
}

/** A hold answers requests, so a replaced secret still gets its new epoch first (step 2a). */
function enterHold(boot: Boot, reason: SyncHoldReason, ctx: StepContext): StartupAdvance {
  if (boot.secret === "replaced") return newEpoch(boot, { kind: "held", reason }, ctx);
  return held(boot, reason);
}

/** The state the evidence holds as served: every vault's head under the given epoch. */
export function servedStateOf(epoch: EpochId, vaults: readonly Vault[]): ServedState {
  return {
    epoch,
    vaults: vaults.map((v) => ({ vault: v.vaultId, head: v.head, headCheck: v.headCheck })),
  };
}

/**
 * A commit that changes only server records. `CommitTransaction` names a vault, and a commit to a
 * vault with no record would open it, so it goes through the first vault, expecting its head.
 */
export function serverCommit(
  vaults: readonly Vault[],
  change: Pick<CommitTransaction, "meta" | "epochs">,
): CommitTransaction | null {
  const vault = vaults[0];
  if (vault === undefined) return null;
  return { vault: vault.vaultId, expect: { head: vault.head, files: [] }, ...change };
}

/** Draws an epoch that no record names, so an epoch is never used twice (FR-077). */
export function freshEpoch(
  random: (bytes: number) => Uint8Array,
  used: readonly EpochRecord[],
): EpochId {
  for (;;) {
    const epoch = epochIdFromBytes(random(16));
    if (!used.some((record) => record.epoch === epoch)) return epoch;
  }
}

/** What a new epoch commits: its meta record and every epoch record it adds or changes. */
export interface EpochChange {
  readonly epoch: EpochId;
  readonly meta: ServerMeta;
  readonly records: readonly EpochRecord[];
}

export interface EpochChangeOptions {
  readonly cause: EpochCause;
  /**
   * A detected or confirmed restore: tokens issued earlier are suspended and
   * `evidenceAcceptPending` is set, so a crash before `accept-journal` assigns no second epoch
   * (FR-078, FR-083).
   */
  readonly restore: boolean;
  /** A replaced secret: `secretReplaced` is set and `secretGeneration` increases (FR-010). */
  readonly secretLost: boolean;
  /**
   * Epochs a rejected request carried or bound, recorded as earlier when the owner confirms the
   * restore, so the same value cannot begin another hold (FR-116).
   */
  readonly evidence?: readonly EpochId[];
}

/**
 * A new, never-used epoch (FR-077): every current record becomes earlier, every issued epoch and
 * every evidence epoch keeps a record (FR-116), and the meta record names the new one. The caller
 * commits it in one transaction, flushed before the new epoch reaches any response.
 */
export function epochChange(
  facts: { readonly meta: ServerMeta; readonly epochs: readonly EpochRecord[] },
  options: EpochChangeOptions,
  ctx: Pick<StepContext, "nowMs" | "random">,
): EpochChange {
  const { meta: before, epochs } = facts;
  const records: EpochRecord[] = epochs
    .filter((record) => record.status === "current")
    .map((record) => ({ ...record, status: "earlier" }));
  const known = (value: EpochId): boolean =>
    epochs.some((record) => record.epoch === value) ||
    records.some((record) => record.epoch === value);
  if (!known(before.currentEpoch)) {
    // FR-116: every issued epoch is kept, so a value bound to it is never unknown at check 4b.
    records.push({
      epoch: before.currentEpoch,
      status: "earlier",
      origin: "issued",
      cause: "first-start",
      createdAt: ctx.nowMs,
    });
  }
  for (const value of new Set(options.evidence ?? [])) {
    if (known(value)) continue;
    records.push({
      epoch: value,
      status: "earlier",
      origin: "recorded-from-request",
      cause: options.cause,
      createdAt: ctx.nowMs,
    });
  }
  const used = [...epochs.filter((r) => !records.some((e) => e.epoch === r.epoch)), ...records];
  const epoch = freshEpoch(ctx.random, used);
  records.push({
    epoch,
    status: "current",
    origin: "issued",
    cause: options.cause,
    createdAt: ctx.nowMs,
  });
  const meta: ServerMeta = {
    ...before,
    currentEpoch: epoch,
    ...(options.restore
      ? {
          evidenceAcceptPending: true,
          devicesSuspendedSince: before.devicesSuspendedSince ?? epoch,
        }
      : {}),
    ...(options.secretLost
      ? {
          secretReplaced: true,
          secretGeneration: toSafeCount(before.secretGeneration + 1),
        }
      : {}),
  };
  return { epoch, meta, records };
}

/**
 * Steps 2 and 2a in one transaction: the new epoch, the old one recorded as earlier, and for a
 * detected restore suspended tokens and `evidenceAcceptPending`, and for a replaced secret
 * `secretReplaced` and the next `secretGeneration` (FR-010, FR-077, FR-082, FR-083, FR-116). The
 * commit is flushed before the new epoch reaches any response.
 */
function newEpoch(boot: Boot, after: AfterEpoch, ctx: StepContext): StartupAdvance {
  const restore = after.kind === "accept";
  const { epoch, meta, records } = epochChange(
    boot,
    {
      cause: restore ? "restore-detected" : "secret-lost",
      restore,
      secretLost: boot.secret === "replaced",
    },
    ctx,
  );
  const transaction = serverCommit(boot.vaults, { meta, epochs: records });
  if (transaction === null) return blocked(notImplemented("epoch-without-vault"));
  const settled: Boot = {
    ...boot,
    epoch,
    meta,
    secret: "current",
    epochs: [...boot.epochs.filter((r) => !records.some((e) => e.epoch === r.epoch)), ...records],
  };
  return {
    job: { job: "startup", stage: "new-epoch", boot: settled, after },
    plan: [{ kind: "commit", transaction }],
  };
}

/** `accept-journal` under the current epoch, then one commit clearing the flag (FR-078). */
function acceptJournal(boot: Boot, next: "startup-check" | "pending"): StartupAdvance {
  const meta: ServerMeta = { ...boot.meta, evidenceAcceptPending: false };
  const transaction = serverCommit(boot.vaults, { meta });
  if (transaction === null) return blocked(notImplemented("epoch-without-vault"));
  return {
    job: { job: "startup", stage: "accepting", boot: { ...boot, meta }, next },
    plan: [
      { kind: "accept-journal", served: servedStateOf(boot.epoch, boot.vaults) },
      { kind: "commit", transaction },
    ],
  };
}

/** Step 3 for the vault at `index`, or step 4 once every vault is done. */
function nextVaultPending(
  boot: Boot,
  index: number,
  retry: boolean,
  prefix: readonly PlannedServerEffect[],
  ctx: StepContext,
): StartupAdvance {
  const vault = boot.vaults[index];
  if (vault === undefined) {
    const gap = nextVaultGap(boot, 0, retry, ctx);
    return { ...gap, plan: [...prefix, ...gap.plan] };
  }
  return {
    job: { job: "startup", stage: "read-pending", boot, vault: index, retry },
    plan: [...prefix, { kind: "read-pending", vault: vault.vaultId }],
  };
}

/** Step 4 for the vault at `index`, or the end of startup once every vault has its gap. */
export function nextVaultGap(
  boot: Boot,
  index: number,
  retry: boolean,
  ctx: StepContext,
): StartupAdvance {
  const vault = boot.vaults[index];
  if (vault === undefined) return nextVaultDisk(boot, 0, retry, []);
  const advanced = advanceForRestart(vault, drawRestartGap(ctx.random));
  if (advanced.kind === "exhausted") {
    return {
      job: { job: "startup", stage: "holding", boot },
      plan: beginHold(vault, boot.meta, "sequence-exhausted", ctx),
    };
  }
  return {
    job: { job: "startup", stage: "gap", boot, vault: index, retry },
    plan: [
      {
        kind: "commit",
        transaction: {
          vault: vault.vaultId,
          expect: { head: vault.head, files: [] },
          vaultUpdate: {
            nextSeq: advanced.nextSeq,
            head: vault.head,
            headCheck: vault.headCheck,
            entryCount: vault.entryCount,
          },
        },
      },
    ],
  };
}

/** The vaults whose unfinished job resumes at step 6, or nothing when none is unfinished. */
function resumeOf(boot: BootFacts): { resume?: readonly VaultId[] } {
  const vaults = [...new Set((boot.runningJobs ?? []).map((job) => job.vaultId))];
  return vaults.length === 0 ? {} : { resume: vaults };
}

/** Step 5 for the vault at `index`, or the end of startup once every vault is checked. */
function nextVaultDisk(
  boot: Boot,
  index: number,
  retry: boolean,
  prefix: readonly PlannedServerEffect[],
): StartupAdvance {
  const vault = boot.vaults[index];
  if (vault === undefined) {
    return {
      job: null,
      plan: [...prefix],
      end: {
        kind: "serving",
        epoch: boot.epoch,
        vaults: boot.vaults.map((v) => v.vaultId),
        retry,
        ...(boot.resume === undefined ? {} : { resume: boot.resume }),
      },
    };
  }
  return {
    job: { job: "startup", stage: "disk", boot, vault: index, retry, run: null },
    plan: [...prefix, { kind: "disk-check", vault: vault.vaultId }],
  };
}

function diskStep(
  job: Extract<StartupJob, { stage: "disk" }>,
  run: DiskRun | null,
  plan: readonly PlannedServerEffect[],
  retry: boolean | undefined,
  _ctx: StepContext,
): StartupAdvance {
  if (run !== null) return { job: { ...job, run }, plan };
  return nextVaultDisk(job.boot, job.vault + 1, job.retry || retry === true, plan);
}
