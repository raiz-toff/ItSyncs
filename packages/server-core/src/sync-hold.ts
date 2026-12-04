/**
 * Sync holds (FR-080, FR-131, machine-interface section 4.3, data-model sections 2.13 and 5.6).
 *
 * - **Durable.** A hold that begins while running is committed in `ServerMeta.syncHold` before
 *   anything answers from it, and `load-boot` restores it, so a restart cannot end it (SP-164).
 *   Every lane input that begins a hold builds it here, so the record has one shape.
 * - **No sequence while held.** A sequenced request is answered `sync-unavailable` naming
 *   `SyncHold.reason` once checks 1 and 2 have run, before any fact is read (SP-163). No lane input
 *   that could assign a sequence runs: the rules below refuse or drop it.
 * - **Lane rules while held.** Only confirm restore, adopt a volume and confirm device list run.
 *   Every other owner action and every web or API change is refused with a typed result and
 *   changes nothing. A disk-watcher change is dropped, since startup step 5 finds it again. A
 *   timer runs only device-state evaluation. A transfer rejection decided before the hold began
 *   is still answered, but does not commit its own hold over the one in force.
 * - **Leaving a hold.** A lane input that ends a hold commits it cleared and returns `leaveHold`
 *   in its advance. The machine then runs startup from a fresh `load-boot`, so steps 2 to 5 run in
 *   order and requests are accepted only after they finish: the restore check is never skipped,
 *   and a hold still on record is entered again (FR-131). A crash during those steps repeats them
 *   at the next start.
 */
import type { EpochId, VaultId } from "@obsidockd/protocol";
import type { PlannedServerEffect } from "./effects.js";
import type { LaneInput, OwnerActionKind } from "./machine.js";
import { alertEffect, type StepContext } from "./pipeline.js";
import type { OwnerAlert, ServerMeta, SyncHold, SyncHoldReason, Vault } from "./ports/index.js";
import { runsWhileHeld } from "./timer-work.js";

/** The only owner actions the lane accepts while the server is held (section 4.3). */
export const HELD_OWNER_ACTIONS: readonly OwnerActionKind[] = [
  "confirm-restore",
  "adopt-volume",
  "confirm-device-list",
];

/** A hold beginning now. `evidenceEpochs` is filled only by check 4b (FR-116). */
export function syncHold(
  reason: SyncHoldReason,
  ctx: Pick<StepContext, "nowMs">,
  evidenceEpochs: readonly EpochId[] = [],
): SyncHold {
  return { reason, startedAt: ctx.nowMs, evidenceEpochs: [...evidenceEpochs] };
}

/** The meta record with the hold in force, and every other field as read. */
export function heldMeta(meta: ServerMeta, hold: SyncHold): ServerMeta {
  return { ...meta, syncHold: hold };
}

/** The owner alert that announces a hold, or null for one that needs none. */
export function holdAlert(reason: SyncHoldReason, vault: VaultId): OwnerAlert | null {
  switch (reason) {
    case "restore-suspected":
      return { kind: "restore-suspected", vault };
    case "sequence-exhausted":
      return { kind: "sequence-exhausted", vault };
    case "wrong-volume":
      return { kind: "wrong-volume" };
    case "journal-unusable":
      return { kind: "journal-unusable" };
    case "rebuild-running":
      return null;
    default:
      return reason satisfies never;
  }
}

/**
 * Begins a hold from a lane input: one commit holds it durably, and only then is the owner
 * alerted, so nothing answers from a hold that a crash could lose (FR-080). The machine enters the
 * hold from the advance's `hold`.
 */
export function beginHold(
  vault: Pick<Vault, "vaultId" | "head">,
  meta: ServerMeta,
  reason: SyncHoldReason,
  ctx: Pick<StepContext, "nowMs">,
): PlannedServerEffect[] {
  const alert = holdAlert(reason, vault.vaultId);
  return [
    {
      kind: "commit",
      transaction: {
        vault: vault.vaultId,
        expect: { head: vault.head, files: [] },
        meta: heldMeta(meta, syncHold(reason, ctx)),
      },
    },
    ...(alert === null ? [] : [alertEffect(alert)]),
  ];
}

/** What the lane does with an input while the server is held. */
export type HeldRule =
  /** Runs. A sequenced request still runs, and is answered `sync-unavailable`. */
  | "proceed"
  /** Answered with a typed refusal, and nothing changes. */
  | "refuse"
  /** Dropped with nothing sent: its source finds it again (step 5) or repeats it. */
  | "drop"
  /** Only its answer is sent: the hold it would record is already in force. */
  | "answer-only";

export function heldRule(input: LaneInput): HeldRule {
  switch (input.kind) {
    case "request":
      return "proceed";
    case "owner-action":
      return HELD_OWNER_ACTIONS.some((known) => known === input.action?.action)
        ? "proceed"
        : "refuse";
    case "server-origin-change":
      return input.change?.origin === "disk-watcher" ? "drop" : "refuse";
    case "timer":
      return runsWhileHeld(input.purpose) ? "proceed" : "drop";
    case "handoff":
      return "answer-only";
    case "vault-job":
      // A running restore or undo pauses, and startup resumes it when the hold ends (section 4.7).
      return "drop";
    default:
      return input satisfies never;
  }
}

/** The answers of a plan, without the commit and alert of a hold already in force. */
export function answersOnly(plan: readonly PlannedServerEffect[]): PlannedServerEffect[] {
  return plan.filter((effect) => effect.kind === "send");
}
