/**
 * A file this device's own reconcile offer committed, whose binding a later answer of the same
 * reconcile ended: the answer showed the file is not at its path any more (FR-071, seed 347). A
 * rollback may have removed it, or the server may have moved it on, as a web move does (seeds 2991 and
 * 4032). The tombstone is marked `unproven` (data-model 3.2) until a pull passes the offer's sequence:
 * the pull starts below it, so it names the file if the server has it.
 */
import type { ContentHash, Seq } from "@obsidockd/protocol";
import { bindingOf, commitEffect, endJob, isLive, runEffects, startJob, storeOf } from "../core.js";
import { Draft } from "../mirror.js";
import { holdsContentAtKey, liveCreateAt } from "../queue/record.js";
import type { DeviceState, EntryJob, EntryRevision } from "../state.js";

type ProofJob = Extract<EntryJob, { stage: "proof" }>;

/**
 * A pulled entry at or above the offer's sequence names a file whose binding ended unproven: the
 * server has it. Returns the state with the hash of the binding's path asked for, or null when there
 * is no such file. The entry starts again once the hash is known (`onProofHash`).
 */
export function startProof(
  state: DeviceState,
  seq: Seq,
  revisions: readonly EntryRevision[],
): DeviceState | null {
  for (const rev of revisions) {
    const ended = bindingOf(storeOf(state), rev.file);
    if (ended === null || isLive(ended) || ended.unproven !== true) continue;
    if (seq < ended.heldContentSeq) continue;
    const job: ProofJob = { kind: "entry", stage: "proof", file: rev.file };
    return startJob(state, job, [{ kind: "vault-hash", path: ended.path }]);
  }
  return null;
}

/**
 * The hash of the path returned. The untouched local file the offer committed is bound again as that
 * file, and the entry that starts again decides it, so it follows the server's move. For anything else
 * at the path, or a path another file or queued create holds by now, only the mark ends: the file is a
 * plain tombstone and the entry is applied as for a file the device does not hold.
 */
export function onProofHash(
  state: DeviceState,
  job: ProofJob,
  hash: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const done = endJob(state);
  const draft = new Draft(store);
  const ended = draft.binding(job.file);
  if (ended === null || ended.unproven !== true) return done;
  const { unproven: _mark, ...rest } = ended;
  const own =
    hash === ended.baseHash &&
    liveCreateAt(store.queue, ended.path) === null &&
    !holdsContentAtKey(store.bindings, ended.canonicalKey);
  if (own) draft.putHolder({ ...rest, tombstone: false });
  else draft.putBinding(rest);
  return runEffects(done, commitEffect(draft.transaction()));
}
