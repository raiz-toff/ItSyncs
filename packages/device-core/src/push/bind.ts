/**
 * The two steps that bind a local file to a server file and move it to the path the server holds
 * (FR-041, FR-052, data-model 3.2). They were in `outcomes.ts`; the unchanged bodies are shared with
 * `queue/record.ts`, which adopts the copy a cold-start offer was answered with.
 */
import type {
  Binding,
  OperationResult,
  QueueItem,
  RevisionRef,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { toSafeCount } from "@obsidockd/protocol";
import { nextIntentId } from "../core.js";
import type { Draft } from "../mirror.js";
import { unsafeServerPath } from "../pull/apply-entry.js";
import type { DeviceState } from "../state.js";

export function seqMax(a: Seq, b: Seq): Seq {
  return a > b ? a : b;
}

export interface Acked {
  readonly revision: RevisionRef;
  readonly seq: Seq | null;
}

/**
 * The binding after an acknowledgement of content this device holds. The acknowledged revision is
 * the file's current revision when the server answered, so it is at least as new as every entry
 * already applied to the binding: the content counts as held from `appliedSeq` on, and nothing
 * newer needs fetching (data-model 3.2, FR-130). A binding the device was only told about, as
 * rule 2a leaves one, so stops counting as never held. Only `matched-history` names content that
 * is not current, so the current revision is still needed after it. An acknowledgement whose
 * position is below an entry already applied names older content, so it changes neither.
 */
export function boundTo(
  draft: Draft,
  state: DeviceState,
  file: Binding["fileId"],
  path: VaultPath,
  acked: Acked,
  hash: Binding["baseHash"],
  outcome: OperationResult["outcome"],
): Binding {
  const prior = draft.binding(file);
  const older = prior !== null && acked.seq !== null && acked.seq < prior.appliedSeq;
  let held = acked.seq ?? (0n as Seq);
  if (prior !== null) {
    held = seqMax(
      held,
      older ? prior.heldContentSeq : seqMax(prior.heldContentSeq, prior.appliedSeq),
    );
  }
  const needsCurrent = outcome === "matched-history" || (older && prior?.needsCurrent === true);
  return {
    fileId: file,
    path,
    canonicalKey: state.settings.paths.canonicalKey(path),
    base: acked.revision,
    baseHash: hash,
    heldContentSeq: held,
    lastAck:
      acked.seq === null
        ? (prior?.lastAck ?? null)
        : { revisionId: acked.revision.revision, seq: acked.seq },
    appliedSeq: prior?.appliedSeq ?? (0n as Seq),
    needsCurrent,
    pending: prior?.pending ?? null,
    ...(prior?.leftover === undefined ? {} : { leftover: prior.leftover }),
    // An acknowledgement changes nothing about whose bytes the path holds (`Draft.putHolder`).
    ...(prior?.localOrder === undefined ? {} : { localOrder: prior.localOrder }),
  };
}

/** The binding an acknowledged create makes holds the local file the create was made from (3.11). */
export function madeFrom(item: QueueItem, bound: Binding): Binding {
  if (item.kind !== "create" || item.local === undefined) return bound;
  return { ...bound, local: item.local };
}

/**
 * FR-041: when an acknowledgement names a current path other than the local file's path, the local
 * file moves there under FR-050, in the same atomic step. The move is an intent, so a crash resumes it.
 */
export function followPath(
  draft: Draft,
  state: DeviceState,
  binding: Binding,
  to: VaultPath,
  expected: Binding["baseHash"],
): Binding {
  // S1: an answer's path is the server's word. The local file never follows it to a path the device
  // must not hold; it stays where it is, and a later entry or fetch decides under rule 5.
  if (unsafeServerPath(state, to) !== null) return binding;
  const intentId = nextIntentId({ ...draft.base, intents: draft.intents() });
  draft.putIntent({
    intentId,
    action: "move",
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: binding.fileId,
    path: binding.path,
    toPath: to,
    contentHash: null,
    expectedSource: expected,
    expectedTarget: "absent",
  });
  return {
    ...binding,
    pending: {
      base: binding.base,
      baseHash: binding.baseHash,
      heldContentSeq: binding.heldContentSeq,
      appliedSeq: binding.appliedSeq,
      path: to,
      canonicalKey: state.settings.paths.canonicalKey(to),
    },
  };
}
