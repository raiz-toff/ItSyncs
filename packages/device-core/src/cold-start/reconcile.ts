/**
 * The cold-start reconcile sequence (FR-066, FR-070, FR-071, FR-075, FR-121, machine-interface
 * section 5.6, data-model 5.3).
 *
 * Steps, in order: record the cold-start ID (`triggers.ts`), begin, read every manifest page, bind
 * by hash, offer (`offers.ts`), download, finish (`finish.ts`), then the first pull.
 *
 * **Durable progress.** `ColdStartProgress` records the cold-start ID before begin is sent, then
 * begin's epoch and lineage (crash point C2 sends begin again with the same ID, and the server
 * answers from its record, SP-125), then each manifest page together with a binding for every file
 * it lists and the token of the next page (C3, SP-149). Those bindings start unbound
 * (`needsCurrent`, nothing held) until a local file is found to hold their content. Every decided
 * offer is recorded with its outcome (C4, C5). A crash anywhere resumes from this record. The
 * signed epoch begin returned is not part of it (data-model 3.7), so a resumed reconcile first
 * sends begin again with the same ID, and the server answers from its record with the same lineage
 * and the signed epoch every later request carries (FR-062, SP-125).
 *
 * **Bind by hash.** Each local file inside the synced set whose hash equals the manifest's content
 * at the same canonical key is bound with no transfer and no new revision (SP-128). Every other
 * local file is offered, unless it is a held item decided under this epoch (FR-138).
 *
 * **Download.** Each manifest file still unbound is downloaded and verified, then written through a
 * `write` intent whose expectation is the state the path was checked in: absent, or holding content
 * an acknowledging outcome preserved on the server. A failed expectation writes nothing and the
 * content now at the path is offered (FR-071, SP-143). A local file at an ancestor or descendant
 * path keeps its place, and the manifest file gets a blocked item (FR-066). A file the device cannot
 * represent, excluded by selective sync, or too large gets a quarantine, exclusion or placeholder.
 * Nothing is deleted on either side (FR-070).
 *
 * **Starting again.** A response under another epoch than the one the reconcile began under starts
 * the reconcile again with a new cold-start ID, keeping every local file and the frozen offers
 * (FR-075, SP-147). `snapshot-expired`, or a page describing another snapshot, reads the manifest
 * again from its first page (FR-121). Neither removes a local file.
 */
import {
  type Binding,
  type ColdStartBeginRequest,
  type ColdStartBeginResponse,
  type ColdStartProgress,
  type ContentHash,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  type FileId,
  type IntentResult,
  type LocalFileInfo,
  type ManifestPage,
  type ManifestRequest,
  type OfferResponse,
  type Response,
  type SafeCount,
  toSafeCount,
  toSeq,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  bindingOf,
  commitEffect,
  endJob,
  ignored,
  isLive,
  liveBindingOf,
  neverHeld,
  nextIntentId,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import { EMPTY_LINE, firstIn, joined } from "../list.js";
import { Draft, isStaged } from "../mirror.js";
import { type RelatedPaths, relatedPaths } from "../path-keys.js";
import {
  downloadEffect,
  expectedHash,
  keepPartial,
  onDownloadResponse,
  resumeDownload,
  revisionDownload,
  sameSourceAgain,
} from "../pull/download.js";
import { droppedRenameSource, forgetEventsAt, forgetEventsOfLeftFile } from "../pull/intents.js";
import { pulledExclusion } from "../pull/released.js";
import { startUpload } from "../push/upload.js";
import { fileKey, lastItemOn } from "../queue/base-resolution.js";
import { holderAt, intentPaths, isSyncedPath, keptCopyAt } from "../queue/record.js";
import { reactToRejection, reactToTransferRejection } from "../rejections.js";
import { rowsBy, rowsThat } from "../row-index.js";
import type { ColdStartJob, DeviceState, PendingEvent } from "../state.js";
import {
  BINDINGS,
  BLOCKED,
  bindingOfFile,
  bindingsAtKey,
  exclusionOf,
  hasMissingItem,
  missingOf,
} from "../tables.js";
import {
  bindingAtKey,
  coldEnvelope,
  decidedOutcome,
  decisionsOf,
  epochChanged,
  excludedAhead,
  later,
  PRESERVING_OUTCOMES,
  pause,
  progressOf,
  retryTimer,
  rulesAheadDue,
  sendColdStart,
  withWork,
  workOf,
} from "./common.js";
import { heldKeeps, releaseHeld } from "./held-items.js";
import {
  checkExcludedOffer,
  confirmThenFinish,
  onExcludedOffer,
  onFrozenRead,
  onOfferHashed,
  onOfferRead,
  onOfferResult,
  onOfferStaged,
  resumeParkedOffer,
  sendOffer,
  startFrozenOffer,
  startLocalOffer,
  undecidedFrozen,
} from "./offers.js";
import { enterColdStart, FRESH_RECONCILE, recordColdStart } from "./triggers.js";

// Choosing the next step.

/** One unit of reconcile work while the lane is idle, or the state unchanged when there is none. */
export function coldStartWork(state: DeviceState, env: DeviceEnv): DeviceState {
  if (state.phase.kind !== "cold-start") return state;
  const work = state.phase.work;
  if (!work.recorded) return recordColdStart(state, env);
  const store = state.store;
  if (store === null || store.state.coldStart === null) return state;
  if (state.pendingResponse !== null) return handleColdStartResponse(state, state.pendingResponse);
  if (state.awaiting !== null) return state;
  if (work.timerDue) return runEffects(withWork(state, { timerDue: false }), [retryTimer()]);
  if (work.paused || state.work.offline) return state;
  const progress = store.state.coldStart;
  // After a crash the signed epoch is learnt again from begin, repeated with the same ID (SP-125).
  if (progress.lineage === null || work.signedEpoch === null) return sendBegin(state);
  if (progress.snapshot === null || progress.manifestPage !== null) return sendManifest(state);
  const intent = store.intents[0];
  if (intent !== undefined) return startApply(state, intent);
  const excluded = checkExcludedOffer(state) ?? resumeParkedOffer(state);
  if (excluded !== null) return excluded;
  if (state.work.uploads.length > 0) {
    return state.work.uploadWaiting ? state : startUpload(state);
  }
  if (work.offer !== null) return sendOffer(state, work.offer);
  if (work.listed === null) {
    return startJob(state, { kind: "cold-start", stage: "list" }, [{ kind: "vault-list" }]);
  }
  const next = work.listed[work.compared];
  if (next !== undefined) {
    const eventsBefore = state.events.length;
    return startJob(state, { kind: "cold-start", stage: "compare", path: next, eventsBefore }, [
      { kind: "vault-hash", path: next },
    ]);
  }
  if (firstIn(work.candidates) !== undefined) return startLocalOffer(state);
  if (undecidedFrozen(state) !== null) return startFrozenOffer(state);
  const file = downloadCandidate(state);
  if (file !== null) return startDownloadCheck(state, file);
  return confirmThenFinish(state);
}

// Begin and the manifest.

function sendBegin(state: DeviceState): DeviceState {
  const progress = progressOf(state);
  const sync = storeOf(state).state;
  const request: ColdStartBeginRequest = {
    ...coldEnvelope(state, "cold-start-begin"),
    kind: "cold-start-begin",
    coldStartId: progress.coldStartId,
    priorLineage: sync.lineage,
  };
  return sendColdStart(state, request);
}

function sendManifest(state: DeviceState): DeviceState {
  const progress = progressOf(state);
  const request: ManifestRequest = {
    ...coldEnvelope(state, "manifest"),
    kind: "manifest",
    coldStartId: progress.coldStartId,
    pageToken: progress.snapshot === null ? null : progress.manifestPage,
  };
  return sendColdStart(state, request);
}

function onBegun(state: DeviceState, response: ColdStartBeginResponse): DeviceState {
  const signed = response.signedEpoch;
  if (signed === null || signed.epoch !== response.epoch) return pause(state);
  const store = storeOf(state);
  const progress = progressOf(state);
  const draft = new Draft(store);
  // Another epoch's history may never have had the files this device held (`KeptCopy.unconfirmed`).
  draft.endKeptCopies((c) => c.unconfirmed !== undefined && c.unconfirmed !== response.epoch);
  draft.setState({
    ...draft.state,
    outstanding: null,
    coldStart: { ...progress, beganUnder: response.epoch, lineage: response.lineage },
  });
  return runEffects(withWork(state, { signedEpoch: signed }), commitEffect(draft.transaction()));
}

/** What the device must record instead of a file it cannot or should not hold (FR-049, FR-066). */
function exclusionFor(
  state: DeviceState,
  path: VaultPath,
  size: number,
): "quarantine" | "excluded" | "placeholder" | null {
  const { capabilities, paths } = state.settings;
  // S1: a manifest path that fails the path rules, such as one that leaves the vault, is never written.
  if (!capabilities.canRepresent(path) || !paths.check(path).ok) return "quarantine";
  const rules = state.capabilities.rules;
  if (!paths.inSyncedSet(path)) return "excluded";
  if (rules !== null && !capabilities.inSelectiveSync(rules, path)) return "excluded";
  if (excludedAhead(state, path)) return "excluded";
  if (!capabilities.fitsOnDevice(size)) return "placeholder";
  return null;
}

/** Reads the manifest again from its first page, keeping every local file (FR-121). */
function readManifestAgain(state: DeviceState): DeviceState {
  const store = storeOf(state);
  const progress = progressOf(state);
  const draft = new Draft(store);
  for (const binding of store.bindings) draft.removeBinding(binding.fileId);
  for (const intent of store.intents) draft.removeIntent(intent.intentId);
  for (const item of store.exclusions) draft.removeExclusion(item.fileId);
  for (const item of store.blocked) {
    if (item.reason === "local-obstacle" || item.reason === "verification-failed") {
      draft.removeBlocked(item);
    }
  }
  draft.setState({
    ...store.state,
    outstanding: null,
    coldStart: { ...progress, snapshot: null, manifestPage: null },
  });
  const reset = withWork(state, { listed: null, compared: 0, candidates: EMPTY_LINE, tried: [] });
  return runEffects(reset, commitEffect(draft.transaction()));
}

function onManifestPage(state: DeviceState, page: ManifestPage): DeviceState {
  const store = storeOf(state);
  const progress = progressOf(state);
  const snapshot = progress.snapshot;
  if (
    snapshot !== null &&
    (page.snapshot.seq !== snapshot.seq ||
      page.snapshot.check !== snapshot.check ||
      page.snapshot.epoch !== snapshot.epoch)
  ) {
    // Every page of one manifest describes one snapshot (FR-121). This one does not.
    return readManifestAgain(state);
  }
  const draft = new Draft(store);
  const { paths } = state.settings;
  // A file the manifest lists is live: no local copy is that of a deleted file (`KeptCopy`).
  const live = new Set<FileId>(page.files.map((file) => file.file));
  draft.endKeptCopies((copy) => live.has(copy.file));
  // The whole manifest has been read: the files of the records it left are deleted on the server.
  if (page.nextPageToken === null) draft.confirmKeptCopies();
  for (const file of page.files) {
    const excluded = exclusionFor(state, file.path, file.size);
    if (excluded !== null) {
      draft.putExclusion(pulledExclusion(file.file, file.path, excluded, file));
      continue;
    }
    // Unbound until a local file is found to hold this content, or it is downloaded.
    draft.putBinding({
      fileId: file.file,
      path: file.path,
      canonicalKey: paths.canonicalKey(file.path),
      base: file.revision,
      baseHash: file.hash,
      heldContentSeq: toSeq(0n),
      lastAck: null,
      appliedSeq: file.lastSeq,
      needsCurrent: true,
      pending: null,
    });
  }
  draft.setState({
    ...draft.state,
    outstanding: null,
    coldStart: {
      ...progress,
      snapshot: page.snapshot,
      manifestPage: page.nextPageToken,
      seen: later(progress.seen, page.snapshot),
    },
  });
  return runEffects(state, commitEffect(draft.transaction()));
}

// Responses.

/** Which response kinds answer each cold-start request. */
export function answersColdStart(kind: string | undefined, response: Response): boolean {
  switch (kind) {
    case "cold-start-begin":
      return response.kind === "cold-start-begun";
    case "manifest":
      return response.kind === "manifest-page" || response.kind === "snapshot-expired";
    case "offer":
      return response.kind === "offer-result";
    default:
      return false;
  }
}

/** A matched response during the reconcile. */
export function handleColdStartResponse(state: DeviceState, response: Response): DeviceState {
  const taken: DeviceState = { ...state, pendingResponse: null, awaiting: null };
  if (response.kind === "rejection") return reactToRejection(taken, response);
  // FR-017, FR-075: the server's history changed under the reconcile, so it starts again.
  if (epochChanged(taken, response)) return enterColdStart(taken, "epoch-changed");
  switch (response.kind) {
    case "cold-start-begun":
      return onBegun(taken, response);
    case "manifest-page":
      return onManifestPage(taken, response);
    case "snapshot-expired":
      return readManifestAgain(taken);
    case "offer-result":
      return onOfferResult(taken, response as OfferResponse);
    default:
      return ignored(taken, "malformed-input");
  }
}

// Comparing local files with the manifest.

function compared(state: DeviceState, candidate: VaultPath | null): DeviceState {
  const work = workOf(state);
  const candidates = candidate === null ? work.candidates : joined(work.candidates, candidate);
  return withWork(endJob(state), { compared: work.compared + 1, candidates });
}

/** Binds a manifest file to the local file that holds its content (SP-128). */
function bind(draft: Draft, binding: Binding, path: VaultPath, key: Binding["canonicalKey"]): void {
  // The local file this pass read at `path` holds the file's content (`putHolder`).
  draft.putHolder({
    ...binding,
    path,
    canonicalKey: key,
    heldContentSeq: binding.appliedSeq,
    needsCurrent: false,
  });
  releaseHeld(draft, path);
  // FR-119: the file this pass recorded missing (`recordAbsentHeld`) stands at the path again: its
  // content was read there, or the pass wrote it. A missing item that waits for the owner stays.
  if (missingOf(draft.missing(), binding.fileId)?.holdId === null) {
    draft.removeMissing(binding.fileId);
  }
  // The local file at `path` is bound to this file now: the item of its refused offer (no file) and
  // this file's own item at the path end. Another file's item there stands (decision AG).
  for (const item of rowsBy(draft.blocked(), BLOCKED, "path", path)) {
    if (item.fileId === null || item.fileId === binding.fileId) {
      draft.removeBlocked(item);
    }
  }
}

/**
 * FR-136, as for an offer's read (`forgetBeforeOfferRead`, seed 77): the vault events received
 * before the read that bound the file describe an earlier file at the path. A rename from it moved
 * that earlier file, never the one the read found there (seeds 1177, 1310).
 */
function onCompared(
  state: DeviceState,
  job: Extract<ColdStartJob, { stage: "compare" }>,
  hash: ContentHash | null,
): DeviceState {
  const { path } = job;
  if (hash === null || !isSyncedPath(state, path) || excludedAhead(state, path))
    return compared(state, null);
  const store = storeOf(state);
  const progress = progressOf(state);
  const binding = bindingAtKey(state, path);
  if (binding !== null && binding.baseHash === hash) {
    if (!binding.needsCurrent) return compared(state, null);
    const draft = new Draft(store);
    bind(draft, binding, path, state.settings.paths.canonicalKey(path));
    const bound = runEffects(compared(state, null), commitEffect(draft.transaction()));
    if (job.eventsBefore === undefined) return bound;
    return forgetEventsAt(bound, job.eventsBefore, path, binding.fileId);
  }
  if (decidedOutcome(progress, path, hash) !== null) return compared(state, null);
  // Owner ruling of 2026-12-01: the untouched copy of a deleted file is not offered (`KeptCopy`).
  if (binding === null && keptCopyAt(store, path)?.contentHash === hash)
    return compared(state, null);
  if (heldKeeps(store.held, path, hash, progress.beganUnder)) return compared(state, null);
  return compared(state, path);
}

// Downloading what is missing.

function excludedFile(state: DeviceState, file: FileId): boolean {
  return exclusionOf(storeOf(state).exclusions, file) !== undefined;
}

/**
 * FR-068, Table K row 7 (owner decision P, 2026-11-23; seed 410 at 180 actions): the binding of a
 * new file the server committed from an offer, after the manifest's snapshot, at this manifest
 * file's path. The server does that only when no live file is at the path, so the manifest's file
 * was deleted or moved since the snapshot. Null when there is none.
 */
function newFileAtPath(state: DeviceState, binding: Binding): Binding | null {
  const snapshot = progressOf(state).snapshot;
  if (snapshot === null || binding.appliedSeq > snapshot.seq) return null;
  return (
    bindingsAtKey(storeOf(state).bindings, binding.canonicalKey).find(
      (other) =>
        other.fileId !== binding.fileId && isLive(other) && other.appliedSeq > snapshot.seq,
    ) ?? null
  );
}

/**
 * True while such a new file still waits for its content to be written at the path: frozen content
 * of a queued operation whose file the user deleted (`offers.ts`). The path is the new file's. This
 * pass writes nothing there for the manifest's file and binds none of the new file's bytes to it:
 * it stays unbound, with no item (rule 2a, owner decision B), and the pull after the reconcile
 * delivers its delete or its move. Before, the pass wrote or bound the old file there, removed the
 * bytes when its delete arrived, and the echo of that removal was taken for the user's delete of
 * the brought-back file.
 */
function pathAwaitsNewFile(state: DeviceState, binding: Binding): boolean {
  const taker = newFileAtPath(state, binding);
  return taker !== null && neverHeld(taker);
}

function downloadCandidate(state: DeviceState): FileId | null {
  const tried = workOf(state).tried;
  for (const binding of rowsThat(storeOf(state).bindings, BINDINGS, "needsCurrent")) {
    if (!isLive(binding) || binding.pending !== null) continue;
    if (tried.includes(binding.fileId) || excludedFile(state, binding.fileId)) continue;
    if (pathAwaitsNewFile(state, binding)) continue;
    return binding.fileId;
  }
  return null;
}

/** Records a blocked item for a manifest file this pass cannot write, and moves on (FR-066). */
function block(
  state: DeviceState,
  binding: Binding,
  reason: "local-obstacle" | "verification-failed",
): DeviceState {
  const draft = new Draft(storeOf(state));
  draft.putBlocked({
    path: binding.path,
    reason,
    fileId: binding.fileId,
    operationId: null,
    contentHash: null,
    targetPath: null,
  });
  const tried = [...workOf(state).tried, binding.fileId];
  return runEffects(withWork(endJob(state), { tried }), [
    ...commitEffect(draft.transaction()),
    {
      kind: "notify-user",
      code: "blocked-item",
      detail: { path: binding.path, file: binding.fileId, reason },
    },
  ]);
}

/** The listed files of each listing by the paths they are related to. */
const relatedListed = new WeakMap<readonly VaultPath[], RelatedPaths<VaultPath>>();

/** A listed file stands above or below `path`. */
function hasObstacle(state: DeviceState, listed: readonly VaultPath[], path: VaultPath): boolean {
  const { paths } = state.settings;
  let related = relatedListed.get(listed);
  if (related === undefined) {
    related = relatedPaths(paths, listed, (local) => local);
    relatedListed.set(listed, related);
  }
  for (const local of related.near(path)) {
    if (paths.isAncestor(local, path) || paths.isAncestor(path, local)) return true;
  }
  return false;
}

function startDownloadCheck(state: DeviceState, file: FileId): DeviceState {
  const binding = bindingOf(storeOf(state), file);
  if (binding === null) return state;
  // FR-049, FR-066 (user-choices seed 8): the rules came to exclude the path after the manifest was read,
  // as before a restart. The file is recorded as the manifest's reading records one, nothing is written
  // there, and what the user has there is the user's: it is neither bound nor offered. A file the pass
  // held there before keeps its binding: the rules decide about it once the reconcile has finished.
  if (exclusionFor(state, binding.path, 0) === "excluded") {
    if (!neverHeld(binding)) return leaveToFetch(state, file);
    const draft = new Draft(storeOf(state));
    const told = { revision: binding.base, hash: binding.baseHash };
    draft.putExclusion(pulledExclusion(file, binding.path, "excluded", told));
    draft.removeBinding(file);
    return runEffects(state, commitEffect(draft.transaction()));
  }
  if (hasObstacle(state, workOf(state).listed ?? [], binding.path))
    return block(state, binding, "local-obstacle");
  return startJob(state, { kind: "cold-start", stage: "download-check", file }, [
    { kind: "vault-hash", path: binding.path },
  ]);
}

/**
 * True when the local file at this manifest file's path is another file the device holds: an
 * outcome bound it there, for example an offer the server committed as a new file at that path
 * because it no longer holds the manifest's file there (Table K row 7, seeds 625 and 185). The
 * bytes at the path are that other file's, never content this file may replace (rule 2a, FR-049,
 * owner decision B).
 */
function heldByAnotherFile(state: DeviceState, binding: Binding): boolean {
  const holder = holderAt(storeOf(state), binding.path);
  return holder !== null && holder.fileId !== binding.fileId && !neverHeld(holder);
}

/**
 * This pass writes nothing for a manifest file whose path another held file took: it stays to be
 * fetched, with no item of its own (owner decision B), and the fetch after the reconcile places it
 * where the server then holds it, or applies its delete without touching the other file.
 */
function leaveToFetch(state: DeviceState, file: FileId): DeviceState {
  return withWork(endJob(state), { tried: [...workOf(state).tried, file] });
}

/** The copy a local file's offer of `hash` at `path` was answered with, when the answer named one. */
function namedCopy(progress: ColdStartProgress, path: VaultPath, hash: ContentHash) {
  const [decided] = decisionsOf(progress.decidedOffers, path, hash);
  if (decided?.copy === undefined || decided.copySeq === undefined) return null;
  return { copy: decided.copy, copySeq: decided.copySeq };
}

/** True when an offer of `hash` this pass made was answered naming a copy. */
function offeredAsCopy(state: DeviceState, hash: ContentHash | null): boolean {
  return progressOf(state).decidedOffers.some((d) => d.copy !== undefined && d.hash === hash);
}

/** True when `binding` is a copy such an answer named and the offered bytes are still staged. */
function namedCopyStaged(state: DeviceState, binding: Binding): boolean {
  return (
    progressOf(state).decidedOffers.some(
      (d) => d.copy?.file === binding.fileId && d.hash === binding.baseHash,
    ) && isStaged(storeOf(state), binding.baseHash)
  );
}

/**
 * SC-005, FR-085, FR-073 (seed 1607): the local file at this manifest file's path holds content the
 * server answered with a conflict copy, and the download is about to replace it. Until the copy
 * stands on this device the local file is the only copy of those bytes here, and a server put back
 * to an older state after the answer has lost its own. The pass cannot see that: no cold-start
 * request declares a position. So the copy is written at its own path first, from the bytes the
 * offer staged and as any file to fetch (FR-049, FR-071), and only then is the path replaced. When
 * the server did lose the copy, the first pull fails its history check, and the next reconcile
 * offers the file at the copy's path (FR-085).
 *
 * The copy is bound as a file to fetch at the answer's position, in the commit before its write, so
 * a crash in between resumes the write. The pull after the reconcile passes over the copy's own
 * entry. That binding is made only where that pull or the manifest states what became of the copy:
 * - the manifest listed it, and this device does not hold it yet;
 * - or it was made after the snapshot under this epoch. An answer with no position (Table K row 3)
 *   is one the server decided for this pass, unless it is a queued operation's recorded answer.
 *
 * With no copy to keep here (none named, already held, changed since, or at a path this device does
 * not sync), null: the path is replaced as before. When the copy cannot be written in this pass,
 * nothing is replaced: the file waits, the finish step keeps the answer (`offeredCopies`), and the
 * local file is adopted as the copy when it is next read unchanged (FR-073).
 */
function keepAsCopy(state: DeviceState, binding: Binding, local: ContentHash): DeviceState | null {
  const store = storeOf(state);
  const progress = progressOf(state);
  const named = namedCopy(progress, binding.path, local);
  const snapshot = progress.snapshot;
  if (named === null || snapshot === null) return null;
  const { copy, copySeq } = named;
  if (excludedFile(state, copy.file)) return null;
  const existing = bindingOf(store, copy.file);
  if (existing !== null) {
    if (!isLive(existing) || !neverHeld(existing) || existing.baseHash !== local) return null;
    if (workOf(state).tried.includes(copy.file) || pathAwaitsNewFile(state, existing)) {
      return leaveToFetch(state, binding.fileId);
    }
    return startDownloadCheck(endJob(state), copy.file);
  }
  if (copy.revision.epoch !== progress.beganUnder) return null;
  const queued = progress.frozenOffers.some((o) => o.path === binding.path && o.hash === local);
  if (copySeq === null ? queued : copySeq <= snapshot.seq) return null;
  if (!state.settings.paths.check(copy.path).ok || !isSyncedPath(state, copy.path)) return null;
  if (exclusionFor(state, copy.path, 0) !== null) return null;
  if (!isStaged(store, local)) {
    return leaveToFetch(state, binding.fileId);
  }
  const draft = new Draft(store);
  draft.putBinding({
    fileId: copy.file,
    path: copy.path,
    canonicalKey: state.settings.paths.canonicalKey(copy.path),
    base: copy.revision,
    baseHash: local,
    heldContentSeq: toSeq(0n),
    lastAck: null,
    appliedSeq: copySeq ?? snapshot.seq,
    needsCurrent: true,
    pending: null,
  });
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

function onDownloadChecked(
  state: DeviceState,
  file: FileId,
  local: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const progress = progressOf(state);
  const binding = bindingOf(store, file);
  if (binding === null) return endJob(state);
  if (local !== null && heldByAnotherFile(state, binding)) return leaveToFetch(state, file);
  if (local === binding.baseHash) {
    const draft = new Draft(store);
    bind(draft, binding, binding.path, binding.canonicalKey);
    return runEffects(endJob(state), commitEffect(draft.transaction()));
  }
  let expected: ContentHash | "absent" | null = null;
  if (local === null) expected = "absent";
  else {
    const outcome = decidedOutcome(progress, binding.path, local);
    if (outcome !== null && PRESERVING_OUTCOMES.includes(outcome)) {
      const kept = keepAsCopy(state, binding, local);
      if (kept !== null) return kept;
      expected = local;
    } else if (
      outcome === null &&
      !heldKeeps(store.held, binding.path, local, progress.beganUnder)
    ) {
      // FR-071: the path holds content nobody has offered yet. It is offered first.
      const work = workOf(state);
      return withWork(endJob(state), { candidates: joined(work.candidates, binding.path) });
    }
  }
  if (expected === null) return block(state, binding, "local-obstacle");
  if (namedCopyStaged(state, binding)) {
    // The copy of a local file this pass offered: its bytes are the staged bytes of that offer.
    const source = revisionDownload(file, binding.base, binding.baseHash);
    const job: Downloading = {
      kind: "cold-start",
      stage: "download-stage",
      file,
      expected,
      download: resumeDownload(state, source).download,
      bytes: null,
    };
    return onDownloadStaged(state, job);
  }
  // FR-101: an interrupted download of this revision continues from the bytes already held.
  const resume = resumeDownload(state, revisionDownload(file, binding.base, binding.baseHash));
  const download = resume.download;
  const job: ColdStartJob = {
    kind: "cold-start",
    stage: "download",
    file,
    expected,
    download,
    bytes: null,
  };
  return startJob(resume.state, job, [downloadEffect(resume.state, download)]);
}

type Downloading = Extract<
  ColdStartJob,
  { stage: "download" | "download-verify" | "download-stage" }
>;

function downloadFailed(state: DeviceState, job: Downloading): DeviceState {
  const again = sameSourceAgain(job.download);
  if (again !== null) {
    return startJob(state, { ...job, stage: "download", download: again, bytes: null }, [
      downloadEffect(state, again),
    ]);
  }
  const binding = bindingOf(storeOf(state), job.file);
  return binding === null ? endJob(state) : block(state, binding, "verification-failed");
}

/**
 * Seed 347: the server answers `download-not-held` for a revision it does not know. For a file this
 * pass bound from an offer's answer, after the manifest's snapshot, and never held, that revision
 * was the answer's own: the server no longer has what it answered with (a rollback removed it).
 * No bytes failed a check, so nothing is blocked. The binding is removed: the device holds nothing
 * of the file, and the pull after the reconcile starts at the snapshot, so it delivers the file's
 * entry when the server does have it. A file the manifest listed is not one: no later entry would
 * bring it back, so it keeps its place and its item (`downloadFailed`). Null when this is not one.
 */
function answeredRevisionGone(state: DeviceState, job: Downloading): DeviceState | null {
  const store = storeOf(state);
  const binding = bindingOf(store, job.file);
  const snapshot = progressOf(state).snapshot;
  if (binding === null || snapshot === null) return null;
  if (!isLive(binding) || !neverHeld(binding) || binding.pending !== null) return null;
  if (binding.appliedSeq <= snapshot.seq) return null;
  const draft = new Draft(store);
  draft.removeBinding(binding.fileId);
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

function onDownloadTransfer(state: DeviceState, job: Downloading, value: unknown): DeviceState {
  const response = value as Response | null;
  const step = onDownloadResponse(job.download, response);
  if (step.kind === "failed" && response?.kind === "download-not-held") {
    const gone = answeredRevisionGone(state, job);
    if (gone !== null) return gone;
  }
  switch (step.kind) {
    case "abort":
      // A rejection that starts the reconcile again ends this one, rather than pausing it to send
      // the same refused download again after the retry timer.
      return (
        (response?.kind === "rejection" ? reactToTransferRejection(state, response) : null) ??
        pause(keepPartial(state, job.download))
      );
    case "failed":
      return downloadFailed(state, job);
    case "more":
      return startJob(state, { ...job, download: step.download }, [
        downloadEffect(state, step.download),
      ]);
    case "complete":
      return startJob(
        state,
        { ...job, stage: "download-verify", download: step.download, bytes: step.bytes },
        [{ kind: "hash-content", bytes: step.bytes }],
      );
    default:
      return step satisfies never;
  }
}

function onDownloadVerified(state: DeviceState, job: Downloading, hash: ContentHash): DeviceState {
  if (job.bytes === null || hash !== expectedHash(job.download)) return downloadFailed(state, job);
  return startJob(state, { ...job, stage: "download-stage" }, [
    { kind: "stage-content", hash, bytes: job.bytes },
  ]);
}

/**
 * The verified bytes are staged. The `write` intent is committed with `started` set, then applied.
 * Its expectation is exactly what the path was checked to hold, so the vault confirms it at the
 * moment of writing (FR-071).
 */
function onDownloadStaged(state: DeviceState, job: Downloading): DeviceState {
  const store = storeOf(state);
  const binding = bindingOf(store, job.file);
  // FR-066: the rules changed since the path was checked. They are read first, then it is checked again.
  if (binding === null || rulesAheadDue(state)) return endJob(state);
  const intent: VaultIntent = {
    intentId: nextIntentId(store),
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: binding.fileId,
    path: binding.path,
    toPath: null,
    contentHash: binding.baseHash,
    expectedSource: job.expected,
    expectedTarget: job.expected,
  };
  const next: ColdStartJob = {
    kind: "cold-start",
    stage: "apply",
    intentId: intent.intentId,
    eventsBeforeApply: state.events.length,
  };
  return startJob(state, next, [
    { kind: "device-commit", transaction: { putIntents: [intent] } },
    { kind: "vault-apply", intent },
  ]);
}

/** Applies a recorded intent again after a crash. Applying twice equals applying once. */
function startApply(state: DeviceState, intent: VaultIntent): DeviceState {
  const store = storeOf(state);
  const binding = downloadOf(store, intent);
  if (binding !== undefined && exclusionFor(state, intent.path, 0) === "excluded") {
    const draft = new Draft(store);
    draft.removeIntent(intent.intentId);
    draft.putExclusion(
      pulledExclusion(binding.fileId, binding.path, "excluded", {
        revision: binding.base,
        hash: binding.baseHash,
      }),
    );
    draft.removeBinding(binding.fileId);
    if (!offeredAsCopy(state, intent.contentHash)) draft.dropStagedIfUnused(intent.contentHash);
    return runEffects(state, commitEffect(draft.transaction()));
  }
  const next: ColdStartJob = { kind: "cold-start", stage: "apply", intentId: intent.intentId };
  return startJob(state, next, [{ kind: "vault-apply", intent }]);
}

/** The binding whose download `intent` writes (`downloadedBy`). */
function downloadOf(store: DeviceStoreSnapshot, intent: VaultIntent): Binding | undefined {
  const { fileId } = intent;
  if (fileId === undefined || fileId === null) return undefined;
  const binding = bindingOfFile(store.bindings, fileId);
  return binding !== undefined && downloadedBy(binding, intent) ? binding : undefined;
}

/** Whether `intent` is the download's write of `binding`'s file, still to be fetched at its path. */
function downloadedBy(binding: Binding, intent: VaultIntent): boolean {
  return (
    binding.fileId === intent.fileId &&
    isLive(binding) &&
    binding.needsCurrent &&
    binding.path === intent.path &&
    binding.baseHash === intent.contentHash
  );
}

/**
 * FR-136, FR-071 (seeds 43 and 52): a download written where the path was checked absent, or over
 * content whose offer was acknowledged, comes after the vault events already waiting when the
 * write was emitted. A rename from that path in them moved the file that was there then, never
 * the downloaded file, as for a pulled write (`forgetLeftFile`).
 */
function forgetLeftByDownload(
  next: DeviceState,
  before: DeviceState,
  job: Extract<ColdStartJob, { stage: "apply" }>,
  result: IntentResult,
): DeviceState {
  if (result.kind !== "applied") return next;
  const intent = storeOf(before).intents.find((i) => i.intentId === job.intentId);
  if (intent === undefined) return next;
  // The file this download is of: the binding the apply then marks as held (`onApplied`).
  const written = downloadOf(storeOf(before), intent);
  return forgetEventsOfLeftFile(
    next,
    job.eventsBeforeApply ?? 0,
    intent,
    true,
    written?.fileId ?? null,
  );
}

/**
 * FR-119 (seed 410): the download replaced the bytes a waiting rename of a bound file had brought to
 * the path, and that rename is dropped (`forgetLeftByDownload`). The file it moved is gone from
 * its source and nothing else says so, so it is recorded missing there, as a file held and gone
 * with no event (a held file only; a file never held is fetched instead). A later save or move
 * onto the source is then a new file, never an edit of it (decision AA).
 */
function recordLeftByRename(
  draft: Draft,
  state: DeviceState,
  intent: VaultIntent,
  eventsBeforeApply: number,
  written: Binding | null,
): void {
  const dropped = droppedRenameSource(state, eventsBeforeApply, intent);
  if (dropped === null) return;
  const { source } = dropped;
  const store = storeOf(state);
  // The file the rename is marked as having moved (seed 368), else the one held at its source.
  const left = dropped.left === null ? holderAt(store, source) : liveBindingOf(store, dropped.left);
  if (left === null || neverHeld(left) || left.path !== source) return;
  if (left.fileId === written?.fileId) return;
  if (hasMissingItem(draft.missing(), left.fileId)) return;
  draft.putMissing({ fileId: left.fileId, path: source, holdId: null });
}

function onApplied(
  state: DeviceState,
  intentId: SafeCount,
  result: IntentResult,
  eventsBeforeApply = 0,
): DeviceState {
  const store = storeOf(state);
  const intent = store.intents.find((i) => i.intentId === intentId);
  if (intent === undefined) return endJob(state);
  const draft = new Draft(store);
  draft.removeIntent(intentId);
  const written = downloadOf(store, intent);
  // The bytes written are the new file's, though the manifest's old file held the same ones.
  const binding = written === undefined || pathAwaitsNewFile(state, written) ? null : written;
  const work = workOf(state);
  let next = endJob(state);
  switch (result.kind) {
    case "applied":
    case "already-applied":
      if (binding !== null) bind(draft, binding, binding.path, binding.canonicalKey);
      if (result.kind === "applied")
        recordLeftByRename(draft, state, intent, eventsBeforeApply, binding);
      // The bytes a copy of this pass's offers is written from stay staged until the finish.
      if (!offeredAsCopy(state, intent.contentHash)) draft.dropStagedIfUnused(intent.contentHash);
      break;
    case "expectation-failed":
      // FR-071: the file changed after it was checked. Nothing was written; its content is offered.
      if (result.found !== "absent") {
        next = withWork(next, { candidates: joined(work.candidates, intent.path) });
      }
      break;
    case "failed":
      if (binding !== null) next = withWork(next, { tried: [...work.tried, binding.fileId] });
      break;
    default:
      return result satisfies never;
  }
  return runEffects(next, commitEffect(draft.transaction()));
}

// Effect results.

/**
 * FR-119, FR-136, owner decision AA (seed 1961): a file this reconcile already holds (bound by
 * hash, or downloaded) whose local file the listing does not have, with no vault event waiting at
 * its path and no intent touching it, is recorded missing there. Vault events wait behind a
 * reconcile (machine-interface 5.6) and a crash loses them, so after a restart the listing is the
 * first record that the file is gone; the startup scan that would say so runs only once the
 * reconcile has finished. Recorded now, before a waiting event or a download can put another file
 * at the path, the file there later is never taken for this one (`missingUnderAnother`,
 * `heldOverMissing`, `arrivedOverMissing`). A waiting event at the path records the file by its own
 * rule, as a delete or a move the user made. Never a delete: the item only reports the file
 * missing, as the scan's does (FR-045). A file the
 * pass is still to fetch, held or not, is left to the download, which writes it (FR-066).
 *
 * A listed path with the same canonical key is the file's own path for this purpose: the user may
 * have changed only its letter case or Unicode form, and the event of that rename may be lost. The
 * file is there under the platform's own name, so the startup scan decides it, as it does without
 * a reconcile.
 */
function recordAbsentHeld(state: DeviceState, listed: readonly VaultPath[]): DeviceState {
  const store = storeOf(state);
  const { paths } = state.settings;
  const present = new Set(
    listed.filter((path) => isSyncedPath(state, path)).map((path) => paths.canonicalKey(path)),
  );
  const touched = new Set<VaultPath>();
  for (const intent of store.intents) for (const at of intentPaths(intent)) touched.add(at);
  const draft = new Draft(store);
  let found = false;
  for (const binding of store.bindings) {
    if (!isLive(binding) || binding.needsCurrent || binding.pending !== null) continue;
    if (present.has(binding.canonicalKey) || touched.has(binding.path)) continue;
    if (binding.leftover?.path === binding.path || !isSyncedPath(state, binding.path)) continue;
    if (hasMissingItem(store.missing, binding.fileId)) continue;
    if (lastItemOn(store.queue, fileKey(binding.fileId))?.kind === "delete") continue;
    if (state.events.some((event) => eventNames(state, event, binding.path))) continue;
    draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
    found = true;
  }
  return found ? runEffects(state, commitEffect(draft.transaction())) : state;
}

/** True when a waiting vault event names `path`, or a folder holding it. */
function eventNames(state: DeviceState, event: PendingEvent, path: VaultPath): boolean {
  const { paths } = state.settings;
  const names = (at: VaultPath): boolean => at === path || paths.isAncestor(at, path);
  return names(event.path) || (event.kind === "rename" && names(event.toPath));
}

export function onColdStartResult(
  state: DeviceState,
  job: ColdStartJob,
  value: unknown,
  env: DeviceEnv,
): DeviceState {
  switch (job.stage) {
    case "list": {
      const listed = (value as readonly LocalFileInfo[]).map((f) => f.path);
      return recordAbsentHeld(withWork(endJob(state), { listed, compared: 0 }), listed);
    }
    case "compare":
      return onCompared(state, job, value as ContentHash | null);
    case "offer-read":
      return onOfferRead(state, job, value as Uint8Array | null);
    case "offer-hash":
      return onOfferHashed(state, job, value as ContentHash, env);
    case "offer-stage":
      return onOfferStaged(state, job);
    case "excluded-offer":
      return onExcludedOffer(state, job, value as ContentHash | null);
    case "frozen-read":
      return onFrozenRead(state, job, value as Uint8Array | null);
    case "download-check":
      return onDownloadChecked(state, job.file, value as ContentHash | null);
    case "download":
      return onDownloadTransfer(state, job, value);
    case "download-verify":
      return onDownloadVerified(state, job, value as ContentHash);
    case "download-stage":
      return onDownloadStaged(state, job);
    case "apply":
      return forgetLeftByDownload(
        onApplied(state, job.intentId, value as IntentResult, job.eventsBeforeApply ?? 0),
        state,
        job,
        value as IntentResult,
      );
    default:
      return job satisfies never;
  }
}

/** Inputs that make a paused reconcile try again: the retry timer, regained network, the app. */
export function resumeReconcile(state: DeviceState): DeviceState {
  if (state.phase.kind !== "cold-start") return state;
  return withWork(
    { ...state, work: { ...state.work, uploadWaiting: false, offline: false } },
    { paused: false },
  );
}

/**
 * The request on the wire is lost. It is sent again after the retry timer (FR-042). The loss of a
 * request given up before can arrive while a later step is under way, which goes on to its end.
 */
export function reconcileConnectionLost(state: DeviceState): DeviceState {
  return withWork({ ...state, awaiting: null }, { paused: true, timerDue: true });
}

export { FRESH_RECONCILE };
