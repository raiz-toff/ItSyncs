/**
 * Offering during a cold-start reconcile (FR-066, FR-068, FR-071, FR-073, FR-085, FR-138).
 *
 * The device offers, one at a time:
 * - every local file inside its synced set that is not bound by hash to the manifest, except a held
 *   item whose content is unchanged and that was decided under the epoch this reconcile began under;
 * - every frozen offer built from the queue, marked as coming from a queued operation, so the
 *   server never treats queued content as history it may discard (Table K rows 4 and 6, FR-068);
 *   held items recorded under another epoch are local files and are offered like any other.
 *
 * Restoring content a rollback removed from the server (FR-085) needs nothing more: that content is
 * a local file or frozen offer the server no longer holds, so Table K commits it or makes a copy.
 *
 * Local content is read, hashed with `hash-content` and staged before the offer, so the bytes an
 * upload sends are exactly the bytes offered (FR-136). An offer that gets `content-missing` keeps
 * its operation ID while the content is uploaded (FR-025). Every decided offer is recorded in
 * `ColdStartProgress.decidedOffers` in the commit that applies its outcome, so a resumed reconcile
 * does not offer it again (FR-073, SP-144). The device never replaces local content here: a file
 * whose content the server preserved keeps its manifest binding unbound, and the download step
 * replaces it only after confirming the file still holds the offered hash (FR-071).
 *
 * **Confirming the queued offers.** A server put back to an older state with no restore evidence
 * keeps its epoch, and no cold-start request declares a position it could check (Table R check 4b),
 * so a pass cannot see that a revision it was answered with is gone (seed 347). The queue items and
 * staged bytes behind the frozen offers are dropped at the finish, so before it the pass sends every
 * frozen queued offer with a preserving answer once more, all in one request and under their
 * operation IDs. The server answers each from its record, or decides it again where the record is
 * gone, and the one response describes one server state. Its position is the one the first pull
 * declares as seen, so a server put back after it fails that pull's history check.
 */
import {
  type Binding,
  type ColdStartProgress,
  type ContentHash,
  type DecidedOffer,
  type DeviceEnv,
  type JournalPosition,
  type OfferRequest,
  type OfferResponse,
  type OperationResult,
  type QueueItem,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  commitEffect,
  endJob,
  isLive,
  newOperationId,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import { firstIn, leftBy } from "../list.js";
import { Draft } from "../mirror.js";
import { forgetBroughtToOffer, forgetEventsAt } from "../pull/intents.js";
import { putTombstone } from "../pull/tombstone.js";
import { isSyncedPath } from "../queue/record.js";
import type { ColdStartJob, DeviceState, PendingOffer } from "../state.js";
import { bindingsAtKey, hasMissingItem } from "../tables.js";
import {
  bindingAtKey,
  coldEnvelope,
  decidedOutcome,
  decisionsOf,
  excludedAhead,
  later,
  PRESERVING_OUTCOMES,
  pause,
  progressOf,
  rulesAheadDue,
  sendColdStart,
  withDecided,
  withWork,
  workOf,
} from "./common.js";
import { canFinish, finishReconcile } from "./finish.js";
import { heldKeeps, recordHeld, releaseHeld } from "./held-items.js";

const BLOCKING_OUTCOMES = {
  "path-rejected": "path-rejected",
  "path-collision": "path-collision",
  "not-representable": "not-representable",
} as const;

/** The first frozen offer no decision covers yet. */
export function undecidedFrozen(state: DeviceState) {
  const progress = progressOf(state);
  return (
    progress.frozenOffers.find((o) => decidedOutcome(progress, o.path, o.hash) === null) ?? null
  );
}

/**
 * FR-045, FR-066: the rules read during the reconcile exclude the path of the local file being offered.
 * Nothing more of it is sent (`onExcludedOffer`). Content a queued operation
 * holds was the user's synced work before, and is offered (FR-068). Null for any other offer.
 */
export function checkExcludedOffer(state: DeviceState): DeviceState | null {
  const { offer } = workOf(state);
  if (offer === null || !offer.local || offer.fromQueuedOperation) return null;
  if (!excludedAhead(state, offer.path)) return null;
  const job: ColdStartJob = { kind: "cold-start", stage: "excluded-offer", offer };
  return startJob(state, job, [{ kind: "vault-hash", path: offer.path }]);
}

/**
 * The offer is held back and its content is not uploaded, also when the user has saved over the file
 * since the device read it (owner ruling): what the user saved last stays in the excluded folder. An
 * offer whose file is gone is dropped.
 */
export function onExcludedOffer(
  state: DeviceState,
  job: Extract<ColdStartJob, { stage: "excluded-offer" }>,
  hash: ContentHash | null,
): DeviceState {
  const { offer } = job;
  const done = endJob(state);
  const uploads = done.work.uploads.filter((h) => h !== offer.hash);
  const work = { ...done.work, uploads, uploadWaiting: false };
  // The rules may include the folder again before the reconcile ends: the same offer goes on then, so a
  // save over the file since does not take its content with it (INV-7; seed 459).
  const { parked = [] } = workOf(done);
  const next = hash === null ? parked : [...parked, offer];
  return withWork({ ...done, work }, { offer: null, parked: next });
}

/** An offer held back while its folder was excluded, which the rules allow again; null for none. */
export function resumeParkedOffer(state: DeviceState): DeviceState | null {
  const { parked = [], offer } = workOf(state);
  const back = offer === null ? parked.find((o) => !excludedAhead(state, o.path)) : undefined;
  if (back === undefined) return null;
  return withWork(state, { offer: back, parked: parked.filter((o) => o !== back) });
}

/** Reads the next local file to offer. */
export function startLocalOffer(state: DeviceState): DeviceState {
  const path = firstIn(workOf(state).candidates);
  if (path === undefined) return state;
  // FR-045, FR-066 (seed 3406): nothing is offered at a path the rules exclude, whichever step found
  // bytes there, as a write started before a restart that met the user's own file in a folder excluded
  // since. They stay the user's file there.
  if (excludedAhead(state, path) || !isSyncedPath(state, path)) {
    return withWork(state, { candidates: leftBy(workOf(state).candidates, path) });
  }
  const job: ColdStartJob = {
    kind: "cold-start",
    stage: "offer-read",
    path,
    eventsBefore: state.events.length,
  };
  return startJob(state, job, [{ kind: "vault-read", path }]);
}

/** Reads a frozen offer's bytes to learn their size. They stay staged, so nothing is staged again. */
export function startFrozenOffer(state: DeviceState): DeviceState {
  const frozen = undecidedFrozen(state);
  if (frozen === null) return state;
  const job: ColdStartJob = {
    kind: "cold-start",
    stage: "frozen-read",
    operationId: frozen.operationId,
  };
  return startJob(state, job, [{ kind: "read-staged", hash: frozen.hash, range: null }]);
}

function dropCandidate(state: DeviceState, path: VaultPath): DeviceState {
  const candidates = leftBy(workOf(state).candidates, path);
  return withWork(endJob(state), { candidates });
}

export function onOfferRead(
  state: DeviceState,
  job: Extract<ColdStartJob, { stage: "offer-read" }>,
  bytes: Uint8Array | null,
): DeviceState {
  // The file went away. Nothing is offered or deleted (FR-070).
  if (bytes === null) return dropCandidate(state, job.path);
  // If the rules changed while the file was read, read the updated rules before hashing or staging.
  if (rulesAheadDue(state)) return endJob(state);
  const next: ColdStartJob = {
    kind: "cold-start",
    stage: "offer-hash",
    path: job.path,
    bytes,
    ...(job.eventsBefore === undefined ? {} : { eventsBefore: job.eventsBefore }),
  };
  return startJob(state, next, [{ kind: "hash-content", bytes }]);
}

export function onOfferHashed(
  state: DeviceState,
  job: Extract<ColdStartJob, { stage: "offer-hash" }>,
  hash: ContentHash,
  env: DeviceEnv,
): DeviceState {
  const progress = progressOf(state);
  const store = storeOf(state);
  if (
    decidedOutcome(progress, job.path, hash) !== null ||
    heldKeeps(store.held, job.path, hash, progress.beganUnder)
  ) {
    return dropCandidate(state, job.path);
  }
  const binding = bindingAtKey(state, job.path);
  if (binding !== null && binding.baseHash === hash) {
    // The file now holds the manifest's content; the comparison binds it on the next pass.
    return withWork(dropCandidate(state, job.path), { listed: null, compared: 0 });
  }
  // The local file holds queued content: one offer covers both, marked as queued (FR-068).
  const frozen = progress.frozenOffers.find((o) => o.path === job.path && o.hash === hash);
  const offer: PendingOffer = {
    operationId: frozen?.operationId ?? newOperationId(env),
    path: job.path,
    hash,
    size: job.bytes.length,
    fromQueuedOperation: frozen !== undefined,
    local: true,
    ...(job.eventsBefore === undefined ? {} : { eventsBeforeRead: job.eventsBefore }),
  };
  const next: ColdStartJob = { kind: "cold-start", stage: "offer-stage", offer };
  return startJob(state, next, [{ kind: "stage-content", hash, bytes: job.bytes }]);
}

export function onOfferStaged(
  state: DeviceState,
  job: Extract<ColdStartJob, { stage: "offer-stage" }>,
): DeviceState {
  return withWork(dropCandidate(state, job.offer.path), { offer: job.offer });
}

export function onFrozenRead(
  state: DeviceState,
  job: Extract<ColdStartJob, { stage: "frozen-read" }>,
  bytes: Uint8Array | null,
): DeviceState {
  const progress = progressOf(state);
  const frozen = progress.frozenOffers.find((o) => o.operationId === job.operationId);
  if (frozen === undefined) return endJob(state);
  if (bytes === null) {
    // FR-068 offers queued content that is still available. These bytes are not.
    const draft = new Draft(storeOf(state));
    draft.setState({
      ...draft.state,
      coldStart: {
        ...progress,
        frozenOffers: progress.frozenOffers.filter((o) => o.operationId !== job.operationId),
      },
    });
    return runEffects(endJob(state), commitEffect(draft.transaction()));
  }
  const offer: PendingOffer = {
    operationId: frozen.operationId,
    path: frozen.path,
    hash: frozen.hash,
    size: bytes.length,
    fromQueuedOperation: frozen.fromQueuedOperation,
    local: false,
  };
  return withWork(endJob(state), { offer });
}

function sendOffers(state: DeviceState, offers: readonly PendingOffer[]): DeviceState {
  const progress = progressOf(state);
  const request: OfferRequest = {
    ...coldEnvelope(state, "offer"),
    kind: "offer",
    coldStartId: progress.coldStartId,
    offers: offers.map((offer) => ({
      operationId: offer.operationId,
      envelope: null,
      kind: "reconcile-offer",
      path: offer.path,
      content: { hash: offer.hash, size: offer.size },
      fromQueuedOperation: offer.fromQueuedOperation,
    })),
  };
  return sendColdStart(
    state,
    request,
    offers.map((offer) => offer.operationId),
  );
}

/** Sends the pending offer. A repeat keeps its operation ID (FR-025, FR-073). */
export function sendOffer(state: DeviceState, offer: PendingOffer): DeviceState {
  return sendOffers(state, [offer]);
}

// Confirming the queued offers before the finish.

/** The latest decision this pass recorded for an offer of `hash` at `path`. */
function lastOutcome(
  progress: ColdStartProgress,
  path: VaultPath,
  hash: ContentHash,
): DecidedOffer["outcome"] | null {
  return decisionsOf(progress.decidedOffers, path, hash).at(-1)?.outcome ?? null;
}

/** The byte length the queue recorded for content a `reconciling` item names. */
function queuedSize(queue: readonly QueueItem[], hash: ContentHash): number | null {
  for (const item of queue) {
    if (item.status !== "reconciling") continue;
    if (item.contentHash === hash && typeof item.contentSize === "number") return item.contentSize;
    if (item.deviceVersionHash === hash && typeof item.deviceVersionSize === "number") {
      return item.deviceVersionSize;
    }
  }
  return null;
}

/**
 * The frozen queued offers the finish would drop the content of: those whose latest answer says the
 * server preserved it. Each is sent as frozen content, whether or not a local file held it then.
 */
export function offersToConfirm(state: DeviceState): PendingOffer[] {
  const progress = progressOf(state);
  const queue = storeOf(state).queue;
  const out: PendingOffer[] = [];
  for (const frozen of progress.frozenOffers) {
    if (!frozen.fromQueuedOperation) continue;
    const outcome = lastOutcome(progress, frozen.path, frozen.hash);
    if (outcome === null || !PRESERVING_OUTCOMES.includes(outcome)) continue;
    const size = queuedSize(queue, frozen.hash);
    if (size === null) continue;
    out.push({
      operationId: frozen.operationId,
      path: frozen.path,
      hash: frozen.hash,
      size,
      fromQueuedOperation: true,
      local: false,
    });
  }
  return out;
}

/**
 * The last step before the finish (seed 347): asks the server once more about every queued offer,
 * in one request. With none to ask about, the reconcile finishes.
 */
export function confirmThenFinish(state: DeviceState): DeviceState {
  if (!canFinish(state)) return state;
  const offers = offersToConfirm(state);
  return offers.length === 0 ? finishReconcile(state) : sendOffers(state, offers);
}

/**
 * True when the server decided this answer now, not before: its position is above every position
 * the pass had received. An answer from the server's record repeats a position the pass was given
 * or one below a head it was given. A new decision the server made at a sequence its lost history
 * had already issued reads as an old one; its content is on the server all the same, and the first
 * pull delivers the entry.
 */
function decidedNow(seenBefore: JournalPosition | null, result: OperationResult): boolean {
  const position = result.position;
  if (position === undefined) return false;
  return (
    seenBefore === null || position.epoch !== seenBefore.epoch || position.seq > seenBefore.seq
  );
}

/**
 * The answer to the confirming request. An answer the server gave before changes nothing. One it
 * decided now, or whose outcome differs from the recorded one, is applied as the offer's decision:
 * the revision the pass was answered with first is gone. When nothing is left to upload or to
 * download the reconcile finishes in the same commit, so this response is the last the pass
 * receives and its position the one the first pull declares.
 */
function onConfirmResult(state: DeviceState, response: OfferResponse): DeviceState {
  const offers = offersToConfirm(state);
  const results = offers.map((o) => response.results.find((r) => r.operationId === o.operationId));
  if (offers.length === 0 || results.some((r) => r === undefined)) return pause(state);
  const store = storeOf(state);
  const progress = progressOf(state);
  const draft = new Draft(store);
  const seen = later(progress.seen, response.seen);
  const answered = { ...store.state, outstanding: null, coldStart: { ...progress, seen } };
  if (results.some((r) => r?.outcome === "retry-later")) {
    draft.setState(answered);
    return runEffects(pause(state), commitEffect(draft.transaction()));
  }
  let uploads = state.work.uploads;
  let decided = progress.decidedOffers;
  let download = false;
  offers.forEach((offer, i) => {
    const result = results[i];
    if (result === undefined) return;
    if (result.outcome === "content-missing") {
      const missing = result.missingContent ?? [offer.hash];
      uploads = [...uploads, ...missing.filter((h) => !uploads.includes(h))];
      return;
    }
    const recorded = lastOutcome(progress, offer.path, offer.hash);
    if (!decidedNow(progress.seen, result) && result.outcome === recorded) return;
    if (result.outcome === "committed" && result.file !== undefined) {
      if (draft.binding(result.file) !== null) return;
      download = true;
    }
    decided = withDecided(decided, {
      path: offer.path,
      hash: offer.hash,
      outcome: result.outcome,
      ...copyFacts(result, response),
    });
    applyDecision(state, draft, offer, result);
  });
  draft.setState({ ...answered, coldStart: { ...answered.coldStart, decidedOffers: decided } });
  if (uploads.length === state.work.uploads.length && !download) {
    return finishReconcile(state, { draft, seen });
  }
  return runEffects(
    { ...state, work: { ...state.work, uploads, uploadWaiting: false } },
    commitEffect(draft.transaction()),
  );
}

/**
 * Applies one decided outcome (Table K, Table O). The decision, the raised seen position and every
 * binding, held or blocked change are one commit (FR-013, FR-073).
 */
function applyDecision(
  state: DeviceState,
  draft: Draft,
  offer: PendingOffer,
  result: OperationResult,
): void {
  const progress = progressOf(state);
  const began = progress.beganUnder;
  const snapshotSeq = progress.snapshot?.seq ?? null;
  const { paths } = state.settings;
  switch (result.outcome) {
    case "committed": {
      const file = result.file;
      const revision = result.revision;
      const position = result.position;
      if (file === undefined || revision === undefined || position === undefined) return;
      const path = result.currentPath ?? offer.path;
      const base = {
        fileId: file,
        path,
        canonicalKey: paths.canonicalKey(path),
        base: revision,
        baseHash: offer.hash,
        appliedSeq: position.seq,
        pending: null,
      };
      if (offer.local) {
        // SP-127, SP-130: the local file is the new file. Its own entry is skipped later.
        const bound = {
          ...base,
          heldContentSeq: position.seq,
          lastAck: { revisionId: revision.revision, seq: position.seq },
          needsCurrent: false,
        };
        // The local file this pass read at the offer's path is now this file: it holds the path
        // after any binding an earlier sync left there (`putHolder`; seeds 8 and 596).
        if (path === offer.path) draft.putHolder(bound);
        else draft.putBinding(bound);
        releaseHeld(draft, offer.path);
      } else {
        // Seeds 227, 557: the server answers a repeated offer with the operation's original answer,
        // an old revision and sequence. A binding the manifest already made for the file at a later
        // sequence names the file's current revision, so the answer must not move it back: the
        // offer is settled and the download step fetches the current content. Both sequences are of
        // the epoch this reconcile began under, because a reconcile removes every binding of an
        // earlier epoch before the manifest binds the files again, so a server restore (sequences
        // going back) never makes an old binding look later. A different epoch is not compared.
        const existing = draft.binding(file);
        if (
          existing !== null &&
          isLive(existing) &&
          position.epoch === began &&
          existing.appliedSeq > position.seq
        ) {
          return;
        }
        // An old answer the server repeats from its record says nothing of a file bound here from a
        // later sequence: that file is live here, and the answer's own file left since (seed 2745).
        endBoundHere(
          draft,
          progress.decidedOffers,
          offer.path,
          file,
          paths.canonicalKey(offer.path),
          position.epoch === began ? position.seq : null,
        );
        // Frozen content that is not on disk: the download step writes it (SP-138).
        draft.putBinding({ ...base, heldContentSeq: toSeq(0n), lastAck: null, needsCurrent: true });
      }
      return;
    }
    case "already-present": {
      if (!offer.local) return;
      releaseHeld(draft, offer.path);
      const file = result.file;
      const revision = result.revision;
      // Row 3 names a copy: the content is preserved there, and the file at the path is the
      // server's, which the download step writes after checking the offered hash (FR-071).
      if (result.copy !== undefined || file === undefined || revision === undefined) return;
      // Row 2: a live file at this key already holds this content. The local file is that file.
      const existing = draft.binding(file);
      const seq = snapshotSeq ?? existing?.appliedSeq ?? toSeq(0n);
      // The local file this pass read at the path is that file (`putHolder`).
      draft.putHolder({
        fileId: file,
        path: offer.path,
        canonicalKey: paths.canonicalKey(offer.path),
        base: revision,
        baseHash: offer.hash,
        heldContentSeq: seq,
        lastAck: null,
        appliedSeq: existing?.appliedSeq ?? seq,
        needsCurrent: false,
        pending: null,
      });
      return;
    }
    case "matched-history":
    case "conflict-copy": {
      // A copy names the server's file at the path: a file this pass bound there is not that file.
      const original = result.outcome === "conflict-copy" ? result.file : undefined;
      if (original !== undefined) {
        const key = paths.canonicalKey(offer.path);
        const at = result.position;
        const answeredAt = at !== undefined && at.epoch === began ? at.seq : null;
        endBoundHere(draft, progress.decidedOffers, offer.path, original, key, answeredAt);
      }
      // The content is preserved on the server. The file at the path is replaced with the server's
      // current content by the download step, after it confirms the offered hash (FR-071, SP-131).
      if (offer.local) releaseHeld(draft, offer.path);
      if (offer.local) replaceHeldAt(state, draft, offer.path);
      return;
    }
    case "held-local":
      if (offer.local && began !== null) recordHeld(draft, offer.path, offer.hash, began);
      return;
    case "path-rejected":
    case "path-collision":
    case "not-representable":
      releaseHeld(draft, offer.path);
      draft.putBlocked({
        path: offer.path,
        reason: BLOCKING_OUTCOMES[result.outcome],
        fileId: null,
        operationId: offer.operationId,
        contentHash: offer.hash,
        targetPath: null,
      });
      return;
    default:
      return;
  }
}

/**
 * Seed 347: the server commits a new file at a path only when no live file is there (Table K row 7).
 * So a committed offer of a new file at `path` proves that a file this same pass bound there by an
 * earlier committed offer (one in `decided`, whose offered hash is the binding's) is no longer
 * live there on the server: a rollback removed it and the pass did not read a manifest since. Its
 * binding ends, as a tombstone as for a file the server no longer has, so the new file holds the
 * path. A binding of an earlier pass, or one with pending values, is left as it stands. The server
 * may as well have moved the file on, which the answer does not say: the tombstone is `unproven`, and
 * the first pull decides (`startProof`; seeds 2991, 4032).
 *
 * A `conflict-copy` proves the same: the copy is made because another file, the one the answer
 * names, holds the path (Table K row 5), so a file this pass bound there is not live there. That
 * answer may be an old one the server repeats from its record (seeds 227, 557), so it ends no
 * binding made at a later sequence of the same epoch (`answeredAt`).
 */
function endBoundHere(
  draft: Draft,
  decided: readonly DecidedOffer[],
  path: VaultPath,
  file: Binding["fileId"],
  key: Binding["canonicalKey"],
  answeredAt: Binding["appliedSeq"] | null = null,
): void {
  for (const bound of bindingsAtKey(draft.bindings(), key)) {
    if (bound.fileId === file || !isLive(bound)) continue;
    if (bound.pending !== null) continue;
    if (answeredAt !== null && bound.appliedSeq > answeredAt) continue;
    const offered = decisionsOf(decided, path, bound.baseHash).some(
      (d) => d.outcome === "committed",
    );
    if (!offered) continue;
    putTombstone(draft, { ...bound, tombstone: true, needsCurrent: false, unproven: true });
  }
}

/**
 * FR-071, FR-073 (seed 476): a reconcile resumed after a crash may offer new local content at a path
 * whose file an earlier pass already bound as held. The download step fetches only a binding that
 * needs its current content, so once a preserving outcome keeps the offered content on the server,
 * that binding is marked to be fetched, and the step replaces the path with the server's content
 * after confirming the offered hash, as for any other file at the path.
 */
function replaceHeldAt(state: DeviceState, draft: Draft, path: VaultPath): void {
  const found = bindingAtKey(state, path);
  // The binding as this decision leaves it: one it just ended is not at the path any more.
  const binding = found === null ? null : draft.binding(found.fileId);
  if (binding === null || !isLive(binding)) return;
  if (binding.needsCurrent || binding.pending !== null) return;
  draft.putBinding({ ...binding, needsCurrent: true });
}

/**
 * FR-136 (seed 77): an outcome that binds the local file it read at the offer's path (`committed`,
 * or `already-present` naming that file) makes it the file the waiting vault events from after the
 * read describe. Events from before the read describe an earlier file at that path: a rename from
 * it moved that earlier file, never the one now bound there (`forgetEventsAt`).
 */
function forgetBeforeOfferRead(
  state: DeviceState,
  draft: Draft,
  offer: PendingOffer,
  result: OperationResult,
): DeviceState {
  if (!offer.local || offer.eventsBeforeRead === undefined) return state;
  const binds =
    result.outcome === "committed" ||
    (result.outcome === "already-present" && result.copy === undefined);
  if (!binds || result.file === undefined) return state;
  // Seed 336: a waiting rename that brought these bytes moves no file once they are a new file's.
  const brought =
    result.outcome === "committed"
      ? forgetBroughtToOffer(state, offer.eventsBeforeRead, offer.path, result.file)
      : { state, file: null };
  const dropped = brought.state;
  const left = brought.file;
  if (left !== null && !hasMissingItem(draft.missing(), left.fileId)) {
    draft.putMissing({ fileId: left.fileId, path: left.path, holdId: null });
  }
  const before = offer.eventsBeforeRead - (state.events.length - dropped.events.length);
  return forgetEventsAt(dropped, before, offer.path, result.file);
}

/**
 * FR-073: what an offer answered `conflict-copy`, or `already-present` naming a copy, tells about the
 * copy, kept on the decided offer for the finish step (`DeviceSyncState.offeredCopies`). Queued content
 * offered at its path tells it too: one offer covers the queued content and a local file holding it at
 * that path (FR-068, `onOfferHashed`), whichever the pass met first, so a file the user put back at
 * the path after the pass listed it is not sent again (seed 3400).
 */
function copyFacts(
  result: OperationResult,
  response: OfferResponse,
): Pick<DecidedOffer, "copy" | "copySeq" | "through"> | Record<string, never> {
  const copy = result.copy;
  const names = result.outcome === "conflict-copy" || result.outcome === "already-present";
  if (!names || copy === undefined) return {};
  return {
    copy: { file: copy.file, path: copy.path, revision: copy.revision },
    copySeq: result.position?.seq ?? null,
    through: result.position?.seq ?? response.seen.seq,
  };
}

/** A matched offer result (wire-protocol section 5, `OfferResponse`). */
export function onOfferResult(state: DeviceState, response: OfferResponse): DeviceState {
  const work = workOf(state);
  const offer = work.offer;
  // No single offer is pending: this answers the request that confirms the queued offers.
  if (offer === null) return onConfirmResult(state, response);
  const result = response.results.find((r) => r.operationId === offer.operationId);
  if (result === undefined) return pause(state);
  const store = storeOf(state);
  const progress = progressOf(state);
  const draft = new Draft(store);
  const seen = later(progress.seen, response.seen);
  const answered = { ...store.state, outstanding: null, coldStart: { ...progress, seen } };
  switch (result.outcome) {
    case "content-missing": {
      // FR-025: nothing was decided. The content is uploaded, then the same offer is sent again.
      draft.setState(answered);
      const missing = result.missingContent ?? [offer.hash];
      const uploads = [
        ...state.work.uploads,
        ...missing.filter((h) => !state.work.uploads.includes(h)),
      ];
      return runEffects(
        { ...state, work: { ...state.work, uploads, uploadWaiting: false } },
        commitEffect(draft.transaction()),
      );
    }
    case "retry-later":
      draft.setState(answered);
      return runEffects(pause(state), commitEffect(draft.transaction()));
    default: {
      draft.setState({
        ...answered,
        coldStart: {
          ...answered.coldStart,
          decidedOffers: withDecided(progress.decidedOffers, {
            path: offer.path,
            hash: offer.hash,
            outcome: result.outcome,
            ...copyFacts(result, response),
          }),
        },
      });
      applyDecision(state, draft, offer, result);
      const next = forgetBeforeOfferRead(withWork(state, { offer: null }), draft, offer, result);
      return runEffects(next, commitEffect(draft.transaction()));
    }
  }
}
