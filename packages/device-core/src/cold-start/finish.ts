/**
 * The finish step of a cold-start reconcile (FR-072, FR-075, FR-120, FR-121).
 *
 * One `device-commit` records the epoch and lineage begin issued, the manifest's snapshot position
 * as the cursor, the seen position, every binding, and `firstPullPending`, and ends the reconcile
 * by clearing `coldStart`. The queue items the reconcile offered leave the queue in the same step
 * (data-model 5.1: `reconciling` to cleared or discarded), and staged bytes nothing names any more
 * are dropped. A crash before this commit resumes the reconcile; a crash after it leaves
 * `firstPullPending` set, so the pull from the snapshot is still the first sequenced request
 * (machine-interface 5.3 step 2). That pull delivers every commit made after the snapshot, the
 * device's own offers included, so the device ends converged (SP-148).
 *
 * The reconcile is never finished across an epoch change or an expired snapshot: those responses
 * start it again before this step can run, keeping every local file (`reconcile.ts`).
 */

import type { JournalPosition, OfferedCopy } from "@obsidockd/protocol";
import { commitEffect, runEffects, storeOf } from "../core.js";
import { Draft } from "../mirror.js";
import { holdsContentAtKey, isSyncedPath, withOfferedCopies } from "../queue/record.js";
import type { DeviceState, VolatileWork } from "../state.js";
import { bindingOfFile } from "../tables.js";
import { decisionsOf, excludedAhead, later, progressOf, workOf } from "./common.js";

/** The volatile work a device starts with once a reconcile has finished. */
function afterReconcile(work: VolatileWork): VolatileWork {
  return {
    ...work,
    pullDue: false,
    startOps: [],
    deferredRetryDue: false,
    waitingGroupRetryDue: false,
    // FR-136: changes made during the reconcile are found again by the scan.
    scanDue: true,
    catchUpScan: true,
    uploads: [],
    uploadWaiting: false,
    intentRetry: [],
    fetchFailed: [],
    resolveRetry: [],
    retryTimerDue: false,
  };
}

/** True when every value the finish step records is in hand. */
export function canFinish(state: DeviceState): boolean {
  const progress = progressOf(state);
  return (
    workOf(state).signedEpoch !== null &&
    progress.lineage !== null &&
    progress.snapshot !== null &&
    progress.manifestPage === null
  );
}

/**
 * FR-073: the decided offers answered with a copy of their content, carried past the finish step
 * when no binding that holds content stands at the offered path, the copy's file has no binding and
 * the copy's path is one this device syncs and can represent.
 */
function offeredCopiesOf(state: DeviceState, draft: Draft): OfferedCopy[] {
  const { paths } = state.settings;
  const bindings = draft.bindings();
  const out: OfferedCopy[] = [];
  const { decidedOffers } = progressOf(state);
  for (const decided of decidedOffers) {
    const { copy, copySeq, through } = decided;
    if (copy === undefined || copySeq === undefined || through === undefined) continue;
    // A later decision of the same content there says where it is now (seed 347).
    if (decisionsOf(decidedOffers, decided.path, decided.hash).at(-1) !== decided) continue;
    if (holdsContentAtKey(bindings, paths.canonicalKey(decided.path))) continue;
    if (bindingOfFile(bindings, copy.file) !== undefined) continue;
    if (!paths.check(copy.path).ok || !isSyncedPath(state, copy.path)) continue;
    if (excludedAhead(state, copy.path)) continue;
    out.push({ path: decided.path, contentHash: decided.hash, copy, copySeq, through });
  }
  return out;
}

/**
 * Ends the reconcile. `answered` is given when the response that confirmed the queued offers ends
 * it (`offers.ts`): the changes that response made and the position it carried, which become part
 * of the one finish commit.
 */
export function finishReconcile(
  state: DeviceState,
  answered: { readonly draft: Draft; readonly seen: JournalPosition | null } | null = null,
): DeviceState {
  const store = storeOf(state);
  const progress = progressOf(state);
  if (!canFinish(state)) return state;
  const draft = answered?.draft ?? new Draft(store);
  const seen = answered === null ? progress.seen : answered.seen;
  for (const item of store.queue) {
    if (item.status === "reconciling") draft.removeItem(item.operationId);
  }
  // FR-072: all bindings are part of the one atomic finish step.
  for (const binding of draft.bindings()) draft.putBinding(binding);
  const named = new Set<string>();
  for (const item of draft.queue()) {
    if (item.contentHash !== null) named.add(item.contentHash);
    if (item.deviceVersionHash !== null) named.add(item.deviceVersionHash);
  }
  for (const intent of draft.intents())
    if (intent.contentHash !== null) named.add(intent.contentHash);
  for (const item of draft.blocked()) if (item.contentHash !== null) named.add(item.contentHash);
  const drop = store.staged.map((s) => s.contentHash).filter((hash) => !named.has(hash));
  draft.setState(
    withOfferedCopies(
      {
        ...store.state,
        epoch: workOf(state).signedEpoch,
        lineage: progress.lineage,
        cursor: progress.snapshot,
        seen: later(seen, progress.snapshot),
        outstanding: null,
        lastPull: null,
        firstPullPending: true,
        coldStart: null,
      },
      offeredCopiesOf(state, draft),
    ),
  );
  const tx = draft.transaction();
  const transaction = drop.length === 0 ? tx : { ...tx, dropStaged: drop };
  const running: DeviceState = {
    ...state,
    job: null,
    awaiting: null,
    pendingResponse: null,
    phase: { kind: "running", next: { kind: "idle" } },
    work: afterReconcile(state.work),
  };
  return runEffects(running, commitEffect(transaction));
}
