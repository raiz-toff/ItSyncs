/**
 * The device machine (machine-interface sections 2 and 5, data-model section 5.2).
 *
 * `step` dispatches the input, then lets the machine choose its next work while the lane is idle,
 * then `settle` sends at most one effect. The device runs one lane, so a durable effect always
 * leaves alone and the next effect waits for its result (rule M3).
 *
 * When the lane is idle the machine does, in order: resume a recorded intent, run the startup scan,
 * record the next waiting vault event, handle a response that arrived while the lane was busy,
 * apply the next entry of the page in progress, and then the first applicable action of
 * machine-interface section 5.3. Recording before applying is what makes a pull entry wait for a
 * recording in progress and for the events received before it (rule 0, FR-136), and a push retry
 * always precedes a pull because of the action order (FR-043).
 */
import {
  type ConfirmHeldResponse,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  type LocalFileInfo,
  type Machine,
  type MachineConfig,
  type PullPage,
  type PushResponse,
  type Response,
  type SelectiveSyncRules,
  type Step,
  toSafeCount,
  type VaultEvent,
  type VaultPath,
} from "@obsidockd/protocol";
import { excludedAhead, rulesAheadDue } from "./cold-start/common.js";
import { bulkOfferDue, offerBulkChoice } from "./cold-start/held-items.js";
import {
  answersColdStart,
  coldStartWork,
  onColdStartResult,
  reconcileConnectionLost,
  resumeReconcile,
} from "./cold-start/reconcile.js";
import { enterColdStart } from "./cold-start/triggers.js";
import {
  changeWork,
  commitEffect,
  endJob,
  ignored,
  markedUnbuilt,
  planEffects,
  runEffects,
  settle,
  startJob,
} from "./core.js";
import {
  DEVICE_TIMER_PURPOSES,
  type DeviceEffect,
  type DeviceEffectResult,
  notImplemented,
} from "./effects.js";
import {
  echoDecided,
  echoNotAsked,
  renameDecided,
  shadowApplied,
  shadowListed,
  shadowRules,
  shadowTidy,
  stampArrival,
  startShadow,
} from "./identity/shadow.js";
import { APP_STATES, type AppState, type DeviceInput } from "./inputs.js";
import { guardLane } from "./lane-guard.js";
import { applyTransaction, noteStaged, withIndexes } from "./mirror.js";
import { nextAction, nextActionFacts, resumableIntent, retriedAtStart } from "./next-action.js";
import { onEntryResult } from "./pull/apply-entry.js";
import { fetchCandidate, onFetchResult, startFetch } from "./pull/fetch-current.js";
import {
  onMemberHash,
  onRetryHash,
  startWaitingRetry,
  touchesWaitingGroup,
} from "./pull/folder-move.js";
import { onHintWork } from "./pull/hints.js";
import { onIntentResult, resumeIntent } from "./pull/intents.js";
import { excludedByRules, onCopyHash } from "./pull/leave-synced-set.js";
import { oldIntents } from "./pull/old-intents.js";
import { awaitsRules, continuePage, handlePullPage } from "./pull/pages.js";
import { onProofHash } from "./pull/unproven.js";
import { startWaitingCycle, waitingCycle } from "./pull/waiting-cycle.js";
import { handlePushResult } from "./push/outcomes.js";
import { pushBatch, sendPull, sendPush } from "./push/send.js";
import { onResolveResult, startResolve } from "./push/stale-rounds.js";
import { onUploadResult, startUpload } from "./push/upload.js";
import {
  isSyncedPath,
  namedAt,
  noteOwnMove,
  noteOwnRemoval,
  onDeleteChecked,
  onHashed,
  onMembersListed,
  onRead,
  onRenameChecked,
  onStaged,
  ownRemovalEcho,
  processNextEvent,
  readOvertaken,
  releaseExclusions,
  releaseKept,
  subjectOnArrival,
} from "./queue/record.js";
import { onListed, onScanHash, startScan } from "./queue/scan.js";
import { reactToRejection, unmatchedReason } from "./rejections.js";
import {
  awaitingCapabilities,
  capabilitiesLost,
  capabilitiesWork,
  onCapabilities,
} from "./server-capabilities.js";
import { RETRY_DELAY_MS, resolveSettings } from "./settings.js";
import { advanceWithin } from "./spin-guard.js";
import {
  type BootLoad,
  type CapabilitiesState,
  type DevicePhase,
  type DeviceState,
  type IgnoredReason,
  type Job,
  NO_REPLY_TIMER,
  type PendingEvent,
  type ReplyTimer,
  type VolatileWork,
} from "./state.js";
import { reportStatus } from "./status.js";
import { appStateWork, onTimerWork } from "./timers.js";
import {
  onUserChoice as carryOutUserChoice,
  checkStaleRemoval,
  confirmHeldLost,
  deferredChoicesDue,
  dropAskedChoices,
  giveHeldNotices,
  handleHeldConfirmation,
  hasExcludedFolderChoices,
  heldNoticesDue,
  nextHeldRemoval,
  onHeldRemovalResult,
  runDeferredChoices,
  runExcludedFolderChoices,
  sendConfirmHeld,
  staleHeldRemoval,
  startHeldRemoval,
} from "./user-choices.js";

export { planEffects, settle } from "./core.js";
export * from "./inputs.js";
export type * from "./state.js";

const NO_WORK: VolatileWork = {
  pullDue: false,
  startOps: [],
  deferredRetryDue: false,
  waitingGroupRetryDue: false,
  confirmHeldDue: false,
  reportDue: false,
  scanDue: false,
  uploads: [],
  uploadWaiting: false,
  intentRetry: [],
  fetchFailed: [],
  resolveRetry: [],
  suspended: false,
  pullOnResume: false,
  offline: false,
  retryTimerDue: false,
};

// Booting (data-model section 5.2).

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRecordList(value: unknown): value is readonly Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord);
}

function isQueueTarget(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind !== "members") return true;
  return isRecordList(value.members) && value.members.every((m) => isRecord(m.target));
}

/** The sync-state fields the machine reads. A record lacking one is malformed, never guessed at. */
function isSyncState(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.counter === "bigint" &&
    "epoch" in value &&
    "lineage" in value &&
    "cursor" in value &&
    "seen" in value &&
    "outstanding" in value &&
    typeof value.firstPullPending === "boolean"
  );
}

function isSnapshot(value: unknown): value is DeviceStoreSnapshot {
  return (
    isRecord(value) &&
    isSyncState(value.state) &&
    isRecordList(value.bindings) &&
    isRecordList(value.queue) &&
    value.queue.every((item) => isQueueTarget(item.target)) &&
    isRecordList(value.staged) &&
    isRecordList(value.blocked) &&
    isRecordList(value.held) &&
    isRecordList(value.missing) &&
    isRecordList(value.exclusions) &&
    isRecordList(value.intents)
  );
}

function isLost(value: unknown): boolean {
  return isRecord(value) && value.kind === "lost";
}

function isSelectiveSyncRules(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.excludedFolders);
}

/** Checks the results whose shape the machine relies on before reading them. */
function isReadableResult(result: DeviceEffectResult): boolean {
  switch (result.effect) {
    case "load-durable":
      return isLost(result.value) || isSnapshot(result.value);
    case "read-capabilities":
      return isSelectiveSyncRules(result.value);
    case "vault-list":
      return isRecordList(result.value);
    default:
      return true;
  }
}

/**
 * FR-063, T155: a store the device cannot trust is lost. The store reports `lost` when a logical
 * store or its `storeStamp` record is missing or the stamps disagree, and a record the machine
 * cannot read is treated the same way.
 */
function bootLoadOf(value: DeviceStoreSnapshot | { readonly kind: "lost" }): BootLoad {
  if (!isSnapshot(value)) return { kind: "lost" };
  const snapshot = withIndexes(value);
  if (value.state.coldStart !== null) return { kind: "resume-cold-start", snapshot };
  if (value.state.epoch === null) return { kind: "no-state", snapshot };
  return { kind: "loaded", snapshot };
}

function beginCapabilitiesRead(state: DeviceState): DeviceState {
  const reading: DeviceState = {
    ...state,
    capabilities: { ...state.capabilities, reading: true, stale: false },
  };
  return planEffects(reading, [{ kind: "read-capabilities" }]);
}

function finishBoot(state: DeviceState, loaded: BootLoad): DeviceState {
  const baseWork: VolatileWork =
    state.work.deferredChoices === undefined
      ? NO_WORK
      : { ...NO_WORK, deferredChoices: state.work.deferredChoices };
  switch (loaded.kind) {
    case "lost":
      return enterColdStart(startShadow({ ...state, work: baseWork }), "lost-state");
    case "no-state":
      return enterColdStart(
        startShadow({ ...state, store: loaded.snapshot, work: baseWork }),
        "no-state",
      );
    case "resume-cold-start":
      return withIntentFiles(
        enterColdStart({ ...state, store: loaded.snapshot, work: baseWork }, "resume"),
        loaded.snapshot,
      );
    case "loaded": {
      const snapshot = loaded.snapshot;
      const running: DeviceState = {
        ...state,
        store: snapshot,
        phase: { kind: "running", next: { kind: "idle" } },
        work: {
          ...baseWork,
          // FR-057: a pull on start, after the retries FR-043 requires.
          pullDue: true,
          startOps: snapshot.queue
            .filter((item) => retriedAtStart(item.status))
            .map((item) => item.operationId),
          waitingGroupRetryDue: true,
          scanDue: true,
          catchUpScan: true,
        },
      };
      return withIntentFiles(running, snapshot);
    }
    default:
      return loaded satisfies never;
  }
}

/**
 * Intents stored before they named their file get it before anything else runs (data-model 3.6).
 * Rows stored before they named their local file get theirs as they are loaded, and the first commit
 * stores them (3.11).
 */
function withIntentFiles(state: DeviceState, snapshot: DeviceStoreSnapshot): DeviceState {
  const started = startShadow(state, (path) => namedAt(snapshot, path));
  const transaction = oldIntents(snapshot);
  return transaction === null ? started : runEffects(started, commitEffect(transaction));
}

// Effect results.

function onCapabilitiesRead(state: DeviceState, rules: SelectiveSyncRules): DeviceState {
  const { ahead } = state.capabilities;
  if (ahead?.reading === true) {
    const read = { ...ahead, rules, reading: false };
    return { ...state, capabilities: { ...state.capabilities, ahead: read } };
  }
  const capabilities = { rules, reading: false, stale: state.capabilities.stale };
  const before = state.capabilities.rules;
  const read = shadowRules({ ...state, capabilities }, before);
  const next: DeviceState = rescanIfWidened(read, before);
  if (capabilities.stale && next.phase.kind === "booting") return beginCapabilitiesRead(next);
  if (next.phase.kind === "booting" && next.phase.loaded !== null) {
    return finishBoot(next, next.phase.loaded);
  }
  return next;
}

/**
 * FR-045, INV-1 (seeds 902, 972): rules that no longer exclude a folder they excluded bring its
 * local files back into the synced set. A new file the user saved there under the rule has no
 * binding and no exclusion record, so only a scan finds it; a scan records it as a new file and
 * never creates a delete. A running device rescans; a booting one scans when the boot finishes.
 */
function rescanIfWidened(state: DeviceState, before: SelectiveSyncRules | null): DeviceState {
  const after = state.capabilities.rules;
  if (before === null || after === null || state.store === null) return state;
  if (state.phase.kind !== "running" && state.phase.kind !== "waiting") return state;
  const included = before.excludedFolders.filter(
    (folder) => !after.excludedFolders.includes(folder),
  );
  if (included.length === 0) return state;
  return changeWork(state, {
    scanDue: true,
    includedFolders: [...(state.work.includedFolders ?? []), ...included],
  });
}

/** Hands a result to the job that planned it, once its last planned effect has returned. */
function continueJob(
  state: DeviceState,
  job: Job,
  result: DeviceEffectResult,
  env: DeviceEnv,
): DeviceState {
  if (state.outbox.length > 0) return state;
  const value: unknown = result.value;
  switch (job.kind) {
    case "effects":
      return state;
    case "record":
      switch (job.stage) {
        case "read":
          return onRead(state, job, value as Uint8Array | null);
        case "hash":
          return onHashed(state, job, value as never);
        case "stage":
          return onStaged(state, job, env);
        case "delete-check":
          return onDeleteChecked(state, job, value as never, env);
        case "rename-check": {
          const next = onRenameChecked(state, job, value as never, env);
          const echo =
            next.job === null && next.events === state.events && next.outbox === state.outbox;
          const heard = echoDecided(next, job.mark, job, value === null, echo);
          if (!echo) renameDecided(state, heard, job, job.mark, null);
          return heard;
        }
        case "members-check": {
          const files = value as readonly LocalFileInfo[];
          const next = onMembersListed(state, job, files, env);
          const disk = new Set(files.map((file) => file.path));
          renameDecided(state, next, job, job.mark, disk);
          return echoNotAsked(next, job.mark);
        }
        default:
          return job satisfies never;
      }
    case "scan":
      return job.stage === "list"
        ? onListed(state, value as readonly LocalFileInfo[])
        : onScanHash(state, job, value as never);
    case "intent":
      return onIntentResult(state, job, value, env);
    case "waiting-retry":
      return onRetryHash(state, job, value as never, env);
    case "entry":
      if (job.stage === "copy") return onCopyHash(state, job, value as never);
      if (job.stage === "proof") return onProofHash(state, job, value as never);
      return job.stage === "members"
        ? onMemberHash(state, job, value as never)
        : onEntryResult(state, job, value, env);
    case "fetch":
      return onFetchResult(state, job, value);
    case "upload":
      return onUploadResult(state, job, value);
    case "resolve":
      return onResolveResult(state, job, value, env);
    case "cold-start":
      return onColdStartResult(state, job, value, env);
    case "held-removal":
      return onHeldRemovalResult(state, job, value);
    default:
      return job satisfies never;
  }
}

function onEffectResult(
  state: DeviceState,
  input: Extract<DeviceInput, { kind: "effect-result" }>,
  env: DeviceEnv,
): DeviceState {
  const ticket = state.inFlight;
  if (ticket === null || ticket.id !== input.id) return ignored(state, "unknown-effect");
  const result: DeviceEffectResult | undefined = input.result;
  // A wrong result leaves the ticket in flight, so the lane stops rather than guessing.
  if (typeof result !== "object" || result === null || result.effect !== ticket.kind) {
    return ignored(state, "result-kind-mismatch");
  }
  if (!isReadableResult(result)) return ignored(state, "malformed-input");
  let cleared: DeviceState = { ...state, inFlight: null, reply: replyAfterResult(state, result) };
  // The mirror follows the store: a commit or a staging is applied when its result returns.
  if (ticket.transaction !== null && cleared.store !== null) {
    cleared = { ...cleared, store: applyTransaction(cleared.store, ticket.transaction) };
  }
  if (ticket.staged !== null && cleared.store !== null) {
    cleared = { ...cleared, store: noteStaged(cleared.store, ticket.staged) };
  }
  switch (result.effect) {
    case "load-durable": {
      if (cleared.phase.kind !== "booting") return cleared;
      const loaded = bootLoadOf(result.value);
      return beginCapabilitiesRead({ ...cleared, phase: { kind: "booting", loaded } });
    }
    case "read-capabilities":
      cleared = onCapabilitiesRead(cleared, result.value);
      break;
    case "vault-apply":
      cleared = noteOwnRemoval(noteOwnMove(cleared, result.value), result.value);
      cleared = shadowApplied(cleared, result.value);
      break;
    case "vault-list":
      cleared = shadowListed(cleared, result.value);
      break;
    default:
      break;
  }
  const job = cleared.job;
  return job === null ? cleared : continueJob(cleared, job, result, env);
}

/**
 * FR-145: the reply timer after an effect result. A transfer's result disarms its timer, and a response in it is a valid reply that
 * ends the back-off; a transport failure does not.
 */
function replyAfterResult(state: DeviceState, result: DeviceEffectResult): ReplyTimer {
  const ticket = state.inFlight;
  const reply = state.reply;
  if (ticket === null) return reply;
  if (result.effect !== "transfer") return reply;
  const guards =
    reply.guards?.kind === "transfer" && reply.guards.effect === ticket.id ? null : reply.guards;
  return { ...reply, guards, expiries: result.value === null ? reply.expiries : 0 };
}

// Responses (section 5.4).

/** A response kind that can answer a request of the outstanding kind. */
function answers(kind: DeviceState["awaiting"], response: Response): boolean {
  if (response.kind === "rejection") return true;
  switch (kind?.kind) {
    case "push":
      return response.kind === "push-result";
    case "pull":
      return response.kind === "pull-page";
    case "confirm-held":
      return response.kind === "held-confirmation";
    default:
      return answersColdStart(kind?.kind, response);
  }
}

function onResponse(
  state: DeviceState,
  input: Extract<DeviceInput, { kind: "response" }>,
): DeviceState {
  if (
    state.phase.kind !== "running" &&
    state.phase.kind !== "waiting" &&
    state.phase.kind !== "cold-start"
  ) {
    return ignored(state, state.phase.kind === "stopped" ? "stopped" : "not-ready");
  }
  const response: Response | undefined = input.response;
  const reason = unmatchedReason(state, response);
  if (reason !== null) return ignored(state, reason);
  if (!answers(state.awaiting, response)) {
    return ignored({ ...state, awaiting: null }, "malformed-input");
  }
  // Matched: it waits for the lane, and later copies of it no longer match (FR-014). It disarms
  // the reply timer and ends the back-off (FR-145).
  return {
    ...state,
    awaiting: null,
    pendingResponse: response,
    reply: { ...state.reply, guards: null, expiries: 0 },
  };
}

function handleResponse(state: DeviceState, response: Response, env: DeviceEnv): DeviceState {
  const taken: DeviceState = { ...state, pendingResponse: null };
  switch (response.kind) {
    case "rejection":
      // No answer to a `confirm-held` request: nothing is removed (FR-138).
      return reactToRejection(dropAskedChoices(taken), response);
    case "held-confirmation":
      return handleHeldConfirmation(taken, response as ConfirmHeldResponse);
    case "push-result":
      return handlePushResult(taken, response as PushResponse, env);
    case "pull-page": {
      const handled = handlePullPage(taken, response as PullPage);
      return clearFirstPull(handled);
    }
    default:
      return ignored(taken, "malformed-input");
  }
}

/**
 * FR-120: the first pull after a reconcile is accepted once a page answers it. The flag clears in
 * the commit that raises `seen`, before any entry is applied.
 */
function clearFirstPull(state: DeviceState): DeviceState {
  if (state.page === null || state.store === null || !state.store.state.firstPullPending) {
    return state;
  }
  const last = state.outbox[state.outbox.length - 1];
  const sync = { ...state.store.state, firstPullPending: false };
  if (last !== undefined && last.kind === "device-commit") {
    const transaction = {
      ...last.transaction,
      state: { ...(last.transaction.state ?? sync), firstPullPending: false },
    };
    return {
      ...state,
      outbox: [...state.outbox.slice(0, -1), { kind: "device-commit", transaction }],
    };
  }
  return planEffects(
    state.job === null ? { ...state, job: { kind: "effects", follow: { kind: "none" } } } : state,
    [{ kind: "device-commit", transaction: { state: sync } }],
  );
}

// Choosing and carrying out the next work.

function phaseCanWork(phase: DevicePhase): boolean {
  return phase.kind === "running" || phase.kind === "waiting";
}

function carryOut(state: DeviceState, without: "send-queued" | null = null): DeviceState {
  const facts = nextActionFacts(state);
  const next = nextAction(without === null ? facts : { ...facts, [without]: false });
  const running: DeviceState =
    state.phase.kind === "running" ? { ...state, phase: { kind: "running", next } } : state;
  switch (next.kind) {
    case "idle":
    case "await-response":
      return state.phase.kind === "running" && state.phase.next.kind === next.kind
        ? state
        : running;
    case "resume-intent": {
      const intent = resumableIntent(running);
      return intent === null ? running : resumeIntent(running, intent);
    }
    case "first-pull":
      return sendPull(running, null);
    case "retry-push": {
      const outstanding = running.store?.state.outstanding?.kind === "push";
      const batch = pushBatch(running, outstanding ? "retry" : "start");
      const sent = sendPush(running, batch);
      // Nothing that was queued at start can be sent now, so that duty is done.
      return sent === running ? changeWork(running, { startOps: [] }) : sent;
    }
    case "pull":
      return sendPull(
        running,
        running.folder?.complete === false ? running.folder.memberOffset : null,
      );
    case "send-queued": {
      const sent = sendPush(running, pushBatch(running, "queued"));
      // A send that would send nothing never stops other work, such as an upload (section 5.3).
      return sent === running ? carryOut(state, "send-queued") : sent;
    }
    case "upload-missing":
      return startUpload(running);
    case "fetch-current": {
      const file = fetchCandidate(running);
      if (file !== null) return startFetch(running, file);
      const cycle = waitingCycle(running);
      return cycle === null ? running : startWaitingCycle(running, cycle);
    }
    case "resolve-stale":
      return startResolve(running);
    case "confirm-held":
      return sendConfirmHeld(running);
    case "send-report":
      return markedUnbuilt(running, notImplemented("send-report"));
    default:
      return next satisfies never;
  }
}

/** Reads the selective-sync rules again after a change of them. */
function readRules(state: DeviceState): DeviceState {
  return startJob(
    { ...state, capabilities: { ...state.capabilities, reading: true, stale: false } },
    { kind: "effects", follow: { kind: "none" } },
    [{ kind: "read-capabilities" }],
  );
}

/** Reads the rules again for the reconcile, or for one such save, alone (`CapabilitiesState.ahead`). */
function readRulesAhead(state: DeviceState): DeviceState {
  const rules = state.capabilities.ahead?.rules ?? null;
  const ahead = { rules, reading: true, due: false };
  return startJob(
    { ...state, capabilities: { ...state.capabilities, ahead } },
    { kind: "effects", follow: { kind: "none" } },
    [{ kind: "read-capabilities" }],
  );
}

/** One unit of idle work, or the state unchanged when there is none. */
function idleWork(state: DeviceState, env: DeviceEnv): DeviceState {
  const job = state.job;
  if (job !== null) {
    if (job.kind !== "effects") return state;
    // A finished effects job runs its follow-up.
    const done = endJob(state);
    return job.follow.kind === "cold-start" ? enterColdStart(done, job.follow.cause) : done;
  }
  // Section 5.6: a reconcile runs its own steps. Vault events wait until it has finished.
  if (state.phase.kind === "cold-start") {
    if (rulesAheadDue(state)) return readRulesAhead(state);
    if (hasExcludedFolderChoices(state)) return runExcludedFolderChoices(state);
    return capabilitiesWork(state) ?? coldStartWork(state, env);
  }
  if (!phaseCanWork(state.phase) || state.store === null) return state;
  if (hasExcludedFolderChoices(state)) return runExcludedFolderChoices(state);
  const released = releaseKept(state);
  if (released !== state) return released;
  const included = releaseExclusions(state);
  if (included !== state) return included;
  const intent = resumableIntent(state);
  if (intent !== null) return resumeIntent(state, intent);
  const removal = nextHeldRemoval(state);
  if (removal !== null) return startHeldRemoval(state, removal);
  const stale = staleHeldRemoval(state);
  if (stale !== null) return checkStaleRemoval(state, stale);
  if (deferredChoicesDue(state)) return runDeferredChoices(state);
  if (heldNoticesDue(state)) return giveHeldNotices(state);
  if (bulkOfferDue(state)) return offerBulkChoice(state);
  if (
    !state.capabilities.reading &&
    state.capabilities.stale &&
    state.page === null &&
    !(state.capabilities.receivedBefore ?? []).some((e) => state.events.includes(e))
  ) {
    return readRules(state);
  }
  if (state.work.scanDue && (state.page === null || state.work.scanWaitsForPage !== true)) {
    return startScan(
      changeWork(state, { scanDue: false, includedFolders: undefined, catchUpScan: undefined }),
      state.work.includedFolders,
      state.work.catchUpScan,
    );
  }
  const before = recordReceivedBefore(state, env);
  if (before !== null) return before;
  if (state.events.length > 0 && canRecordUnderRules(state, state.events[0] as PendingEvent)) {
    return processNextEvent(state, env, (event) => canRecordUnderRules(state, event));
  }
  if (state.pendingResponse !== null) return handleResponse(state, state.pendingResponse, env);
  if (state.page !== null && awaitsRules(state))
    return readRules(changeWork(state, { scanWaitsForPage: true }));
  if (state.page !== null) return continuePage(state);
  // Section 5.3 step 1: a waiting group is retried on start, after an acknowledgement for one of
  // its members, and after a local change at a path one of its members needs.
  if (state.work.waitingGroupRetryDue) return startWaitingRetry(state);
  if (!state.capabilities.reading && state.capabilities.stale) return readRules(state);
  if (state.work.retryTimerDue) {
    return runEffects(changeWork(state, { retryTimerDue: false }), [
      { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) },
    ]);
  }
  if (state.phase.kind === "waiting") return state;
  return capabilitiesWork(state) ?? carryOut(state);
}

/** Lets the machine work until it emits an effect or has nothing to do. */
function advance(state: DeviceState, env: DeviceEnv): DeviceState {
  return advanceWithin(state, env, idleWork);
}

// The other inputs, each stated for every phase.

function onStart(state: DeviceState): DeviceState {
  if (state.phase.kind !== "created") return ignored(state, "already-started");
  return planEffects({ ...state, phase: { kind: "booting", loaded: null } }, [
    { kind: "load-durable" },
  ]);
}

/** Returns the reason an input cannot act in this phase, or null when it can. */
function notActionable(phase: DevicePhase): IgnoredReason | null {
  switch (phase.kind) {
    case "created":
      return "not-started";
    case "booting":
      return "not-ready";
    case "stopped":
      return "stopped";
    case "running":
    case "waiting":
    case "cold-start":
      return null;
    default:
      return phase satisfies never;
  }
}

function onSelectiveSyncChanged(state: DeviceState): DeviceState {
  switch (state.phase.kind) {
    case "created":
      return ignored(state, "not-started");
    case "stopped":
      return ignored(state, "stopped");
    case "booting":
    case "running":
    case "waiting":
    case "cold-start":
      // A change never creates a delete or move (SP-039). The rules are read again when idle; during
      // booting the read that finishes the boot must return rules at least this new.
      return markMade({ ...state, capabilities: rulesChanged(state) }, state.capabilities.stale);
    default:
      return state.phase satisfies never;
  }
}

/**
 * FR-045, seed 129: the events waiting when the rules change were made under the rules the device
 * holds, so they are recorded under them; any event received after the change waits until the rules
 * are read again. A second change before that read keeps the first change's events, so the events
 * between the two are recorded under the newest rules.
 */
function rulesChanged(state: DeviceState): CapabilitiesState {
  const before = state.capabilities.stale
    ? (state.capabilities.receivedBefore ?? [])
    : state.events.filter((event) => !("scanned" in event && event.scanned === true));
  const { ahead, ...held } = state.capabilities;
  const next = ahead === undefined ? {} : { ahead: { ...ahead, due: true } };
  return { ...held, ...next, stale: true, receivedBefore: before };
}

/**
 * FR-045, SP-039, data-model 3.10 (seeds 2793 and 1413): a waiting rename was made under the rules
 * the device holds when the rules change, or under rules changed since that the device has not read.
 * When the held rules keep its target in the synced set, the user moved the file inside it, and it
 * is marked so (`PendingEvent.madeInside`): its recording never makes it a move out of the synced
 * set, a delete, though the rules read before it is recorded exclude the target. That happens when
 * an event the device made stands ahead of it (recorded under the new rules, seed 2793), or when
 * the rules change again before they are read (seed 1413). Only that decision changes: the rename
 * is otherwise recorded as before, and an event the device made is never marked. The kept list of
 * events received before the change names the marked objects.
 *
 * The mirror of it (seed 1310): a rename received before the first change, whose target the held
 * rules exclude, took its file out of the synced set, or moved it inside an excluded folder
 * (decision BE). It is marked so (`PendingEvent.madeOutside`) and recorded so, though the rules
 * read before it is recorded include the target, as when an event the device made stands ahead of
 * it. A rename received after a first change the device has not read (`again`) was made under
 * rules it never read and, now that they change again, never will: no rules it knows say that the
 * user moved the file out of the synced set, so a rename from a synced path is marked as made inside
 * it and is never a delete (seed 5728).
 *
 * A waiting delete of the user's at a path the held rules sync is marked too, at the first change: it is
 * the delete of a synced file, recorded as one whatever rules are read before it (user-choices seed 869).
 */
function markMade(state: DeviceState, again: boolean): DeviceState {
  const marked = new Map<PendingEvent, PendingEvent>();
  const events = state.events.map((event) => {
    if (event.kind === "delete" && event.own !== true && event.madeInside !== true) {
      if (again || !isSyncedPath(state, event.path)) return event;
      const made: PendingEvent = { ...event, madeInside: true };
      marked.set(event, made);
      return made;
    }
    if (event.kind !== "rename") return event;
    if (event.madeInside === true || event.madeOutside !== undefined) return event;
    const excluded = excludedByRules(state, event.toPath);
    const unknown = again && excluded && !excludedByRules(state, event.path);
    const inside = isSyncedPath(state, event.toPath) || unknown;
    if (!inside && (again || !excluded)) return event;
    const within = !inside && excludedByRules(state, event.path);
    const next: PendingEvent = inside
      ? { ...event, madeInside: true }
      : { ...event, madeOutside: within ? "within" : "out" };
    marked.set(event, next);
    return next;
  });
  if (marked.size === 0) return state;
  const received = state.capabilities.receivedBefore;
  const capabilities =
    received === undefined
      ? state.capabilities
      : { ...state.capabilities, receivedBefore: received.map((e) => marked.get(e) ?? e) };
  return { ...state, events, capabilities };
}

/** Whether this waiting event may be recorded under the rules the device holds now. */
function canRecordUnderRules(state: DeviceState, event: PendingEvent): boolean {
  const { stale, receivedBefore } = state.capabilities;
  return !stale || (receivedBefore ?? []).includes(event);
}

/**
 * FR-045 (user-choices seed 26): the user saved the file at this path again since the rules changed. Its
 * bytes are that later save's by now. When the rules as they are now exclude the path (read ahead for this
 * alone), it waits with that one for the rules: a save made in a folder the user had excluded is not sent
 * for the sake of the one before it. Null when no such save waits, or an event in between names the path.
 */
function savedSinceChange(state: DeviceState, head: PendingEvent): DeviceState | null {
  if (head.kind !== "create" && head.kind !== "modify") return null;
  // A save put behind its file's rename (`cameFrom`) is such a save too (seed 5128): the later one takes
  // its place as the arriving file's save.
  if (head.renamedFrom !== undefined) return null;
  const { paths } = state.settings;
  const received = state.capabilities.receivedBefore ?? [];
  for (const [at, next] of state.events.entries()) {
    if (at === 0) continue;
    const moved = next.kind === "rename" ? [next.path, next.toPath] : [next.path];
    if (!moved.some((path) => path === head.path || paths.isAncestor(path, head.path))) continue;
    if (next.kind !== "create" && next.kind !== "modify") return null;
    if (next.path !== head.path) return null;
    // Another save of before the change, which the later one takes along as well.
    if (received.includes(next)) continue;
    const from = head.cameFrom === undefined ? {} : { cameFrom: head.cameFrom };
    const events = [...state.events.slice(1, at), { ...next, kind: head.kind, ...from }];
    return { ...state, events: [...events, ...state.events.slice(at + 1)] };
  }
  return null;
}

/**
 * Data-model 3.10: the event at the head of the list was received before a change of the rules
 * and is recorded under the rules the device holds, one event at a time. A save the device
 * records after a later rename (`deferPastRename`, FR-136) is still that save: the event put back
 * for it takes its place among the events received before the change, so the events behind it are
 * not left to be recorded under the new rules. Returns null when the head is no such event.
 *
 * An event the device made of the vault as it is now (a file a scan found) is never one of them:
 * it is recorded under the new rules, and so are the events behind it.
 */
function recordReceivedBefore(state: DeviceState, env: DeviceEnv): DeviceState | null {
  const { stale, receivedBefore } = state.capabilities;
  const head = state.events[0];
  if (!stale || head === undefined || receivedBefore?.includes(head) !== true) return null;
  const later = savedSinceChange(state, head);
  if (later !== null) {
    const { ahead } = state.capabilities;
    if (ahead === undefined || (ahead.due && !ahead.reading)) return readRulesAhead(state);
    if (excludedAhead(state, head.path)) return later;
  }
  const next = processNextEvent(state, env, (event) => event === head);
  if (head.kind !== "create" && head.kind !== "modify") return next;
  const tail = state.events.slice(1);
  if (next.events.length === tail.length && next.events.every((e, at) => e === tail[at])) {
    return next;
  }
  const before = new Set(state.events);
  const put = next.events.filter((e) => e.kind === head.kind && !before.has(e));
  const moved = put.length === 1 ? put[0] : undefined;
  if (moved === undefined) return next;
  const received = [...(next.capabilities.receivedBefore ?? []), moved];
  return { ...next, capabilities: { ...next.capabilities, receivedBefore: received } };
}

function resumeIfWaiting(state: DeviceState): DeviceState {
  return state.phase.kind === "waiting"
    ? { ...state, phase: { kind: "running", next: { kind: "idle" } } }
    : state;
}

/**
 * FR-145: the reply timer expired. A request still outstanding is treated exactly as a lost
 * connection; a transfer still in flight exactly as a transfer whose transport failed, and its
 * late result, if one comes, is ignored as an unknown effect. A timer for a request or transfer
 * that is no longer waiting changes nothing, and so does a timer started by an earlier effect than
 * the one the device now waits for, which the driver may deliver before the later effect replaces
 * it. Nothing durable changes either way (FR-042).
 */
function onReplyTimer(state: DeviceState, effect: unknown, env: DeviceEnv): DeviceState {
  const guards = state.reply.guards;
  if (guards === null || effect !== guards.effect) return ignored(state, "reply-timer-disarmed");
  const expired: DeviceState = {
    ...state,
    reply: { guards: null, expiries: state.reply.expiries + 1 },
  };
  if (guards.kind === "capabilities" && awaitingCapabilities(state)) {
    return onConnectionLost(capabilitiesLost(expired));
  }
  if (guards?.kind === "request" && state.awaiting?.counter === guards.counter) {
    return onConnectionLost(expired);
  }
  const ticket = state.inFlight;
  if (guards?.kind === "transfer" && ticket?.kind === "transfer" && ticket.id === guards.effect) {
    const result: DeviceEffectResult = { effect: "transfer", value: null };
    return onEffectResult(expired, { kind: "effect-result", id: ticket.id, result }, env);
  }
  return ignored(state, "reply-timer-disarmed");
}

function onTimer(
  state: DeviceState,
  input: Extract<DeviceInput, { kind: "timer" }>,
  env: DeviceEnv,
): DeviceState {
  const purpose = input.purpose;
  if (!DEVICE_TIMER_PURPOSES.includes(purpose)) return ignored(state, "malformed-input");
  const blocked = notActionable(state.phase);
  if (blocked !== null) return ignored(state, blocked);
  if (purpose === "reply") return onReplyTimer(state, input.effect, env);
  if (state.phase.kind === "cold-start") return resumeReconcile(state);
  return resumeIfWaiting(onTimerWork(state, purpose));
}

function onAppState(state: DeviceState, appState: AppState): DeviceState {
  if (!APP_STATES.includes(appState)) return ignored(state, "malformed-input");
  const blocked = notActionable(state.phase);
  if (blocked !== null) return ignored(state, blocked);
  const changed = changeWork(state, appStateWork(state, appState));
  if (state.phase.kind === "cold-start") {
    return appState === "suspended" || appState === "background"
      ? changed
      : resumeReconcile(changed);
  }
  return appState === "suspended" || appState === "background" ? changed : resumeIfWaiting(changed);
}

function onHint(state: DeviceState): DeviceState {
  const blocked = notActionable(state.phase);
  if (blocked !== null) return ignored(state, blocked);
  // A reconcile ends with a pull from its snapshot, which covers whatever the hint announced.
  if (state.phase.kind === "cold-start") return ignored(state, "not-ready");
  return onHintWork(state);
}

/** The request on the wire is lost. It is retried, and nothing is cleared (FR-042, FR-043). */
function onConnectionLost(state: DeviceState): DeviceState {
  const blocked = notActionable(state.phase);
  if (blocked !== null) return ignored(state, blocked);
  if (state.phase.kind === "cold-start") return reconcileConnectionLost(state);
  const lost = state.awaiting;
  const next = changeWork(
    { ...state, awaiting: null },
    { offline: true, retryTimerDue: true, pullDue: state.work.pullDue || lost?.kind === "pull" },
  );
  return lost?.kind === "confirm-held" ? confirmHeldLost(next) : next;
}

function pendingEventOf(event: VaultEvent): PendingEvent | null {
  if (typeof event !== "object" || event === null || typeof event.path !== "string") return null;
  switch (event.kind) {
    case "create":
    case "modify":
    case "delete":
      return { kind: event.kind, path: event.path };
    case "rename":
      return typeof event.toPath === "string"
        ? { kind: "rename", path: event.path, toPath: event.toPath }
        : null;
    default:
      return null;
  }
}

/** A vault event joins the ordered in-memory list (FR-136). Its modification time is ignored. */
function onVaultEvent(
  state: DeviceState,
  input: Extract<DeviceInput, { kind: "vault-event" }>,
): DeviceState {
  if (state.phase.kind === "created") return ignored(state, "not-started");
  if (state.phase.kind === "stopped") return ignored(state, "stopped");
  const received = pendingEventOf(input.event);
  if (received === null) return ignored(state, "malformed-input");
  // The echo of a removal the device applied itself is no event of the user's (`noteOwnRemoval`).
  const own = ownRemovalEcho(state, withSubject(state, received));
  const subject = own.event.kind === "rename" ? own.event.subject : undefined;
  const [stamped, event] = stampArrival(own.state, own.event, subject ?? null);
  const at = event.kind === "rename" ? [event.path, event.toPath] : [event.path];
  const overtaken = readOvertaken(stamped, event);
  const queued = noteAbsentAtDelete({ ...overtaken, events: [...overtaken.events, event] }, event);
  return state.store !== null && touchesWaitingGroup(state, at)
    ? changeWork(queued, { waitingGroupRetryDue: true })
    : queued;
}

/** A rename event carries the file it is about, decided as it arrives (`subjectOnArrival`). */
function withSubject(state: DeviceState, event: PendingEvent): PendingEvent {
  if (event.kind !== "rename") return event;
  const subject = subjectOnArrival(state, event.path, event.toPath);
  return subject === undefined ? event : { ...event, subject };
}

/**
 * A delete event arriving at a path where a bound file already has a missing item reports some
 * other file gone from there: one the user saved and deleted unrecorded, or one the device wrote
 * and removed itself. It is noted so its delete check never takes it for that file's delete
 * (FR-045, FR-119; `deletedAt`).
 */
function noteAbsentAtDelete(state: DeviceState, event: PendingEvent): DeviceState {
  if (state.store === null) return state;
  if (event.kind === "rename") return noteAbsentAtRename(state, event.path);
  if (event.kind !== "delete") return state;
  const { path } = event;
  const files = state.store.missing.filter((m) => m.path === path).map((m) => m.fileId);
  if (files.length === 0) return state;
  // The files and not the path: another file bound there may be the one the user deleted (seed 3320).
  const noted = [...(state.work.absentAtDelete ?? []), { path, files }];
  return changeWork(state, { absentAtDelete: noted });
}

/** How many rename notes are kept: a rename is recorded long before so many more arrive. */
const ABSENT_AT_RENAME_KEPT = 32;

/**
 * A rename event arriving while bound files at or under its source already have a missing item:
 * those files were not there for the user to move, so they are no members of the folder move the
 * event records (FR-044, FR-119; `filesUnder`).
 */
function noteAbsentAtRename(state: DeviceState, from: VaultPath): DeviceState {
  const { paths } = state.settings;
  const files = (state.store?.missing ?? [])
    .filter((m) => m.path === from || paths.isAncestor(from, m.path))
    .map((m) => m.fileId);
  if (files.length === 0) return state;
  const noted = [...(state.work.absentAtRename ?? []), { path: from, files }];
  return changeWork(state, { absentAtRename: noted.slice(-ABSENT_AT_RENAME_KEPT) });
}

/** A scan's findings never create a delete (FR-045). The device rescans with its own listing. */
function onScanResult(state: DeviceState): DeviceState {
  const blocked = notActionable(state.phase);
  if (blocked !== null) return ignored(state, blocked);
  return changeWork(state, { scanDue: true, catchUpScan: true });
}

function onUserChoice(
  state: DeviceState,
  input: Extract<DeviceInput, { kind: "user-choice" }>,
): DeviceState {
  if (
    state.phase.kind === "booting" &&
    typeof input.choice === "object" &&
    input.choice !== null &&
    input.choice.item === "excluded-folder"
  ) {
    return carryOutUserChoice(state, input.choice);
  }
  const blocked = notActionable(state.phase);
  return blocked !== null ? ignored(state, blocked) : carryOutUserChoice(state, input.choice);
}

function dispatch(state: DeviceState, input: DeviceInput, env: DeviceEnv): DeviceState {
  if (typeof input !== "object" || input === null) return ignored(state, "malformed-input");
  switch (input.kind) {
    case "start":
      return onStart(state);
    case "effect-result":
      return onEffectResult(state, input, env);
    case "response":
      return onResponse(state, input);
    case "connection-lost":
      return onConnectionLost(capabilitiesLost(state));
    case "capabilities":
      return onCapabilities(state, input);
    case "hint":
      return onHint(state);
    case "vault-event":
      return onVaultEvent(state, input);
    case "scan-result":
      return onScanResult(state);
    case "app-state":
      return onAppState(state, input.state);
    case "selective-sync-changed":
      return onSelectiveSyncChanged(state);
    case "user-choice":
      return onUserChoice(state, input);
    case "timer":
      return onTimer(state, input, env);
    default:
      input satisfies never;
      return ignored(state, "malformed-input");
  }
}

// The machine.

function startState(config: MachineConfig): DeviceState {
  return {
    settings: resolveSettings(config),
    phase: { kind: "created" },
    nextEffectId: 1,
    outbox: [],
    inFlight: null,
    capabilities: { rules: null, reading: false, stale: false },
    store: null,
    awaiting: null,
    reply: NO_REPLY_TIMER,
    pendingResponse: null,
    work: NO_WORK,
    events: [],
    kept: [],
    ownMoves: [],
    ownRemoves: [],
    job: null,
    page: null,
    folder: null,
    lastError: null,
    lastNote: null,
  };
}

export const deviceMachine: Machine<DeviceState, DeviceInput, DeviceEffect, DeviceEnv> = {
  start(config: MachineConfig): DeviceState {
    return startState(config);
  },
  step(state, input, env): Step<DeviceState, DeviceEffect> {
    const fresh: DeviceState = state.lastNote === null ? state : { ...state, lastNote: null };
    const next = guardLane(fresh, dispatch(fresh, input, env));
    return settle(reportStatus(shadowTidy(advance(next, env))));
  },
};
