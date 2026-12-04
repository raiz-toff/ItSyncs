/**
 * The device machine's state and the work in progress it holds (rule M5).
 *
 * The device runs one lane: one effect in flight at a time. Work happens in jobs. A job owns the
 * lane from its first effect to its last, and the machine starts the next job only when the lane is
 * idle. Everything here except the mirror of durable state is lost on a crash, and every job is
 * written so that a crash at any effect boundary leaves the store in a state a restart resumes from.
 */
import type {
  CapabilitiesResponse,
  ContentHash,
  Counter,
  DeviceReaction,
  DeviceStoreSnapshot,
  DeviceTransaction,
  DownloadRequest,
  FileId,
  HeldItem,
  IntentResult,
  OperationId,
  PullPage,
  QueueFileRef,
  QueueTarget,
  Rejection,
  Response,
  RevisionId,
  RevisionRef,
  SafeCount,
  SelectiveSyncRules,
  Seq,
  SequencedKind,
  SignedEpoch,
  VaultPath,
} from "@obsidockd/protocol";
import type { DeviceEffectKind, NotImplemented, PlannedDeviceEffect } from "./effects.js";
import type { EventMark } from "./identity/observer.js";
import type { Shadow } from "./identity/shadow.js";
import type { Shelf } from "./identity/shelf.js";
import type { UserChoice } from "./inputs.js";
import type { Line, List } from "./list.js";
import type { NextAction } from "./next-action.js";
import type { DeviceSettings } from "./settings.js";
import type { DeviceStatus } from "./status.js";

export type ColdStartCause =
  | "lost-state"
  | "no-state"
  | "resume"
  | "rejected"
  | "rejected-after-hold"
  | "rejected-unverified"
  | "outcome"
  | "positions"
  /** A response under another epoch than the one the reconcile began under (FR-075). */
  | "epoch-changed";

export type StopReason = Extract<DeviceReaction, "stop-update" | "stop-pair-again" | "stop-report">;

export type DevicePhase =
  /** `start` has returned and the `start` input has not arrived. */
  | { readonly kind: "created" }
  | { readonly kind: "booting"; readonly loaded: BootLoad | null }
  | { readonly kind: "running"; readonly next: NextAction }
  | { readonly kind: "waiting"; readonly code: Rejection["code"] }
  | {
      readonly kind: "cold-start";
      readonly cause: ColdStartCause;
      readonly work: ReconcileWork;
    }
  | { readonly kind: "stopped"; readonly reason: StopReason };

export type DevicePhaseKind = DevicePhase["kind"];

/** What `load-durable` found, kept until the capabilities have been read. */
export type BootLoad =
  | { readonly kind: "lost" }
  | { readonly kind: "no-state"; readonly snapshot: DeviceStoreSnapshot }
  | { readonly kind: "resume-cold-start"; readonly snapshot: DeviceStoreSnapshot }
  | { readonly kind: "loaded"; readonly snapshot: DeviceStoreSnapshot };

export interface CapabilitiesState {
  /** Held until the next `selective-sync-changed` input. */
  readonly rules: SelectiveSyncRules | null;
  readonly reading: boolean;
  /** The rules changed while a read was in flight, so its answer may already be old. */
  readonly stale: boolean;
  /**
   * While `stale`: the waiting vault events the device had received when the rules changed, which
   * are recorded under the rules it holds. The rules are read again before any other event is
   * recorded. Volatile, like the event list (data-model 3.8). Absent means none.
   */
  readonly receivedBefore?: readonly PendingEvent[];
  /**
   * While `stale`, in a reconcile, or for a save whose file was saved again since the change (seed 26 of the
   * user-choices profile): the rules as read since the change (FR-066). The reconcile writes
   * and offers nothing in a folder they exclude; the events and everything else wait for the reading
   * after the reconcile, which ends this. `due` when the rules changed again since. Volatile.
   */
  readonly ahead?: {
    readonly rules: SelectiveSyncRules | null;
    readonly reading: boolean;
    readonly due: boolean;
  };
}

export interface EffectTicket {
  readonly id: number;
  readonly kind: DeviceEffectKind;
  /** A `device-commit` in flight, applied to the mirror when its result returns. */
  readonly transaction: DeviceTransaction | null;
  /** A `stage-content` in flight, noted in the mirror when its result returns. */
  readonly staged: ContentHash | null;
}

/**
 * What a running reply timer guards (FR-145). `effect` is the ID of the `send` or `transfer` that
 * started it; a `timer` input naming another effect is an earlier timer and changes nothing.
 */
export type ReplyGuard =
  /** The sequenced request with this counter, while it is outstanding. */
  | { readonly kind: "request"; readonly counter: Counter; readonly effect: number }
  /** The `transfer` effect with this ID, while it is in flight. */
  | { readonly kind: "transfer"; readonly effect: number }
  /** The `send-capabilities` effect with this ID, while its answer is awaited (FR-094). */
  | { readonly kind: "capabilities"; readonly effect: number };

/**
 * Reading the server's capabilities (FR-088, FR-094). Only a device that supports more than one
 * protocol version asks, once per run of its machine, before its first sequenced request. Volatile:
 * after a restart the device asks again. Absent (or null) while it has no answer and is not asking.
 */
export type ServerCapabilitiesState =
  /** A capabilities request is on the wire, or about to leave. No sequenced request is sent. */
  | { readonly kind: "asking" }
  /** The answer arrived and waits for the lane to be idle before it is acted on. */
  | { readonly kind: "answered"; readonly capabilities: CapabilitiesResponse }
  /**
   * The answer was acted on: the device sends at the version it chose. With `batching`, what the
   * server said it can take in one request; absent for a server that said nothing.
   */
  | {
      readonly kind: "known";
      readonly inlineContent?: {
        readonly maxContentBytes: number;
        readonly maxRequestBytes: number;
      };
      readonly downloadMany?: { readonly maxContents: number; readonly maxBytes: number };
    };

/**
 * The reply timer (FR-145). Every `send` and every `transfer` carries the timeout, and the driver
 * starts the timer as the effect leaves. A matching response, or the transfer's result, disarms it;
 * a response that does not match changes nothing here. None of this is durable: after a restart
 * nothing is outstanding, and the back-off starts again.
 */
export interface ReplyTimer {
  /** What the running timer guards, or null when it is disarmed. */
  readonly guards: ReplyGuard | null;
  /** Consecutive expiries with no valid reply between them. Sets the retry back-off. */
  readonly expiries: number;
}

export const NO_REPLY_TIMER: ReplyTimer = { guards: null, expiries: 0 };

export type IgnoredReason =
  | "already-started"
  | "not-started"
  | "not-ready"
  | "stopped"
  | "unknown-effect"
  | "result-kind-mismatch"
  | "unmatched-response"
  | "unknown-rejection"
  | "malformed-input"
  | "epoch-differs"
  | "page-start-differs"
  /** A reply timer fired for a request or transfer that is no longer waiting (FR-145). */
  | "reply-timer-disarmed"
  /** A user choice names no such item, or a choice that is not offered for it now (FR-134). */
  | "choice-not-offered";

/** What the last step did with an input it did not act on (rule M7). */
export type StepNote =
  | { readonly note: "ignored"; readonly reason: IgnoredReason }
  | { readonly note: "not-implemented"; readonly detail: NotImplemented };

/**
 * One vault event waiting in the ordered in-memory list (FR-136). `mark` is its number and its stamp
 * (data-model 3.11).
 */
export type PendingEvent = UnmarkedEvent & { readonly mark?: EventMark };

type UnmarkedEvent =
  | {
      readonly kind: "create" | "modify";
      readonly path: VaultPath;
      /**
       * Made by a scan for a file it listed at the path of a queued create recorded absent
       * (`QueueItem.foundAbsent`): another file than that create's. While it waits, no vault event
       * at the path brings the create's file back (owner decision X of 2026-11-23).
       */
      readonly found?: true;
      /**
       * Made by a scan for a file it listed: what the user saved there without an event the device
       * still has. When the read finds no file, a rename of it or of a folder above it may be on its
       * way, as for an event of the user's (`noteUnread`). Volatile.
       */
      readonly scanned?: true;
      /**
       * A create the device made of a user's rename onto `path`, from this path, when a write of
       * its own emptied the source (`forgetEventsAt`). The event is still the arrival of that
       * renamed file for the delete check (`userRenameOnto`, FR-130, owner decision AI). Volatile.
       */
      readonly renamedFrom?: VaultPath;
      /**
       * Made by `deferPastRename` for a save that waited ahead of a user's rename of its folder
       * (or of its file): the content came with that rename from this path, where the save was
       * made. The file at `path` is the arriving file, not an edit of one already bound there
       * (owner decision Q). Volatile.
       */
      readonly cameFrom?: VaultPath;
    }
  | {
      readonly kind: "delete";
      readonly path: VaultPath;
      /**
       * Files the device put at `path` after this event had reached the core: the event removed an
       * earlier file and is never the delete of one of these (`forgetEventsAt`, seed 630).
       */
      readonly spares?: readonly FileId[];
      /**
       * The event is the echo of a removal this device applied to the vault itself
       * (`noteOwnRemoval`): no file of the user's was deleted, so its check names no file and
       * queues no delete (FR-045, INV-3). Volatile.
       */
      readonly own?: true;
      /**
       * The event was waiting when the selective-sync rules changed, and the rules the device held then
       * kept the path in the synced set (`markMade`, user-choices seed 869): the user deleted a synced
       * file, so its delete is recorded whatever rules the device has read since (FR-045). Volatile.
       */
      readonly madeInside?: true;
    }
  | {
      readonly kind: "rename";
      readonly path: VaultPath;
      readonly toPath: VaultPath;
      /** Paths under a renamed folder whose file did not move with it (`forgetLeftFile`). */
      readonly except?: readonly VaultPath[];
      /**
       * The bound file this rename moved away from `path`: the device found the path empty and
       * wrote another file there after the event had reached the core (`markLeftFile`, seed 301).
       */
      readonly left?: FileId;
      /**
       * The file the device held at `path` when this event reached the core, with no waiting event
       * or step of its own still to change what stood there (`subjectOnArrival`): the file the
       * user's rename was about. Absent when the device could not tell. Volatile.
       */
      readonly subject?: QueueFileRef;
      /**
       * Files the device itself put at `path`, or under it, after this event had reached the core
       * (`markWrittenSince`): the user's rename moved none of them. Volatile.
       */
      readonly wrote?: readonly FileId[];
      /**
       * Paths this rename brought a file to, `toPath` or one under it, where the device put
       * another file of its own after this event had reached the core, the file the rename
       * brought having left the path again (`markVacated`, seeds 692 and 913).
       * The rename is recorded as a move of that file to a path it is no longer at. Volatile.
       */
      readonly vacated?: readonly VaultPath[];
      /**
       * The event was waiting when the selective-sync rules changed, and the rules the device held
       * then kept `toPath` in the synced set (`markMade`, seeds 2793 and 1413). The user
       * moved the file inside the synced set, so it is recorded as a move, never as a move out,
       * whatever rules the device has read since (FR-045, SP-039). Volatile.
       */
      readonly madeInside?: true;
      /**
       * The event was waiting when the selective-sync rules changed, and the rules the device held
       * then excluded `toPath` (`markMade`, seed 1310): the user moved the file out of the synced
       * set (`out`), or renamed it inside a folder those rules excluded (`within`, decision BE). It
       * is recorded so, whatever rules the device has read since (data-model 3.10). Volatile.
       */
      readonly madeOutside?: MadeOutside;
    };

/** Which rename outside the synced set a waiting event was (`PendingEvent.madeOutside`). */
export type MadeOutside = "out" | "within";

/**
 * A file move this device applied to the vault itself, from one path to another inside the vault
 * (a `move` intent, a `write` that changes the path, or a direct group-move step). Its rename echo
 * may reach the core late, after a later step filled the source again (FR-130). The record lives as
 * long as the echo can: the platform's pending events and the adapter's echo table do not outlive
 * a crash, so an echo always comes from a step applied since the last start.
 */
export interface OwnMove {
  readonly fileId: FileId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
}

/**
 * A removal this device applied to the vault itself, whose delete event is still to arrive. `sure`
 * says the step checked that a file stood at the path, so the platform reports its removal. A step
 * that vacated a path it expected empty (a write to a new path of a file with no local copy)
 * removed nothing the device knows of: a platform may still report a delete there, so one is
 * expected only until an event shows a file arriving at the path.
 */
export interface OwnRemoval {
  readonly path: VaultPath;
  readonly sure: boolean;
}

/** A file a recorded rename found at neither of its places (`VolatileWork.leftByRename`). */
export interface LeftByRename {
  readonly ref: QueueFileRef;
  /** Where the rename would have put it. */
  readonly at: VaultPath;
}

/** A save whose read found no file at `path` (`VolatileWork.unreadSaves`). */
export interface UnreadSave {
  readonly path: VaultPath;
  readonly mark?: EventMark;
}

/** A folder move of the device's own, acknowledged (`VolatileWork.ownFolderMoves`). */
export interface OwnFolderMove {
  readonly seq: Seq;
  readonly revision: RevisionId;
  readonly files: readonly FileId[];
}

/** The facts only machine state can supply, because they are not durable. */
export interface VolatileWork {
  readonly pullDue: boolean;
  /** Operations queued when the app started, retried before any pull (FR-043). */
  readonly startOps: readonly OperationId[];
  /** A retry timer fired or an upload finished, so deferred items count again. */
  readonly deferredRetryDue: boolean;
  /** Set on start, after an acknowledgement for a member, and after a local change it needs. */
  readonly waitingGroupRetryDue: boolean;
  readonly confirmHeldDue: boolean;
  readonly reportDue: boolean;
  /** The startup scan has not run yet (FR-136), or another scan is due. */
  readonly scanDue: boolean;
  /**
   * The rules were read again while a page was applied (`awaitsRules`). A scan they ask for waits for the
   * page, so the events waiting are recorded first, as when the rules are read after the page.
   */
  readonly scanWaitsForPage?: true | undefined;
  /**
   * The scan that is due may find what changed while the device was not running: the startup scan,
   * the one after a reconcile, or one the adapter's listing asked for. Any other scan is of a device
   * that ran all along. Absent means no.
   */
  readonly catchUpScan?: true;
  /**
   * Folders the rules excluded and no longer do, until the rescan they cause has started. That scan
   * finds a file at the path of a bound file recorded missing before the inclusion as a new file
   * (owner decisions I and AA, seed 339). Absent means none.
   */
  readonly includedFolders?: readonly VaultPath[];
  /**
   * For each delete event that arrived while bound files at its path already had a missing item
   * (FR-119): the path and those files, until its delete check ends. The event is never such a file's
   * delete; an event that arrived before the file was found missing still is (FR-045).
   */
  readonly absentAtDelete?: readonly {
    readonly path: VaultPath;
    readonly files: readonly FileId[];
  }[];
  /**
   * For each rename event that arrived while bound files at or under its source already had a
   * missing item (FR-119): the source and those files. Such a file was not in the folder the user
   * moved; one found missing only after the event arrived moved with it (FR-044). The newest few
   * are kept.
   */
  readonly absentAtRename?: readonly {
    readonly path: VaultPath;
    readonly files: readonly FileId[];
  }[];
  /**
   * Files a recorded folder rename left where they were bound, because the listing taken for it did
   * not show them at its new place, the newest few: a rename whose event had not arrived may have
   * taken them on from there (FR-018; `chainedFiles`). Absent means none.
   */
  readonly leftByRename?: readonly LeftByRename[];
  /**
   * `remove-local-copy` choices waiting for the server's confirmation (FR-138). `sent` marks those
   * the outstanding `confirm-held` request asks about. Volatile, so a restart drops them and the
   * items stay held (machine-interface section 5.7). Absent means none.
   */
  readonly heldChoices?: readonly HeldChoice[];
  /**
   * Saves whose read found no file, the newest few: a rename the event of which had not arrived may
   * have taken the file on, and then the save is read where that rename put it (FR-136). Absent means
   * none.
   */
  readonly unreadSaves?: readonly UnreadSave[];
  /**
   * The device's own folder moves acknowledged since start whose pulled entry is still to come, each
   * by its place in the journal, the one revision its acknowledgement named and the files it named.
   * The entry gives the operations recorded on its members since their revisions (FR-026). Absent
   * means none.
   */
  readonly ownFolderMoves?: readonly OwnFolderMove[];
  /** `remove-held` intents committed since start, applied in order. Absent means none. */
  readonly heldRemovals?: readonly SafeCount[];
  /**
   * Choices that arrived during a cold-start reconcile, or before the first pull after one was
   * accepted, and `download-again` choices. They are carried out once that pull is accepted and the
   * lane is idle. Absent means none.
   */
  readonly deferredChoices?: readonly UserChoice[];
  /**
   * The held items the last bulk request named (FR-118). A bulk choice applies to these items
   * alone, while each still holds the content named. Absent means no bulk request since start.
   */
  readonly bulkOffered?: readonly HeldItem[];
  /**
   * The bytes an interrupted download of immutable content already holds, so the next download of
   * the same source continues from its offset (FR-101). Absent means none.
   */
  readonly partialDownload?: DownloadProgress;
  /**
   * Contents a download brought beside the one it named (`DownloadResponse.more`), not yet used. A
   * later download of a revision with one of these hashes takes its bytes from here and asks the
   * server nothing; the bytes are hashed and compared like downloaded ones before anything is
   * staged. Volatile and bounded by the server's limit: a crash loses them and they are asked for
   * again. Absent means none.
   */
  readonly moreContents?: readonly { readonly hash: ContentHash; readonly bytes: Uint8Array }[];
  /** Content `content-missing` named, waiting to be uploaded (FR-025). */
  readonly uploads: readonly ContentHash[];
  /** An upload stopped, so uploads wait for the retry timer. */
  readonly uploadWaiting: boolean;
  /** Intents whose last application failed with an I/O error, retried on the retry timer. */
  readonly intentRetry: readonly SafeCount[];
  /** Files whose fetch of the current revision failed; they are tried again after the next pull. */
  readonly fetchFailed: readonly FileId[];
  /** Stale operations whose resolution could not finish now, tried again on the retry timer. */
  readonly resolveRetry: readonly OperationId[];
  /** The operating system has suspended the app, so its active time is not counting. */
  readonly suspended: boolean;
  /** The pull timer fired while suspended, so a pull is due on resume. */
  readonly pullOnResume: boolean;
  /** The server could not be reached. Nothing is sent until the network returns or a retry is due. */
  readonly offline: boolean;
  /** A retry timer is to be scheduled when the lane is idle. */
  readonly retryTimerDue: boolean;
}

/** One `remove-local-copy` choice, with the held content it was made for (FR-134, FR-138). */
export interface HeldChoice {
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  readonly sent: boolean;
  /**
   * The user's notice that the removal could not be confirmed (FR-138): `due` once a request for
   * it was lost, `given` once emitted. Absent until then. It is given once per choice.
   */
  readonly notice?: "due" | "given";
}

/**
 * Applying a `remove-held` intent committed after the server's confirmation (`apply`), or checking
 * one left by an earlier run, which is never resumed (`check`, data-model 3.6).
 */
export interface HeldRemovalJob {
  readonly kind: "held-removal";
  readonly stage: "apply" | "check";
  readonly intentId: SafeCount;
  /** As for an intent job: the waiting vault events when `vault-apply` was emitted. */
  readonly eventsBeforeApply?: number;
}

/** The sequenced request on the wire. Its response is matched by counter alone (FR-014). */
export interface Awaiting {
  readonly counter: Counter;
  readonly kind: SequencedKind;
}

export type FollowUp =
  | { readonly kind: "none" }
  | { readonly kind: "cold-start"; readonly cause: ColdStartCause };

/** A job that only emits planned effects in order and then runs its follow-up. */
export interface EffectsJob {
  readonly kind: "effects";
  readonly follow: FollowUp;
}

/** The content recording the step that emits `vault-read` decided (FR-136). */
export interface ContentPlan {
  readonly path: VaultPath;
  readonly kind: "create" | "edit";
  readonly target: QueueTarget;
  readonly base: RevisionRef | null;
  readonly derivedFromHash: ContentHash | null;
  /** A held item at the path: the content it holds is not a change (FR-074). */
  readonly heldHash: ContentHash | null;
}

export type RecordJob =
  | {
      readonly kind: "record";
      readonly stage: "read";
      readonly plan: ContentPlan;
      /** A rename onto the path arrived while the read was in flight (`readOvertaken`). */
      readonly overtaken?: true;
      /** The event is one a scan made for a file it listed. */
      readonly scanned?: true;
      readonly mark?: EventMark;
      /** The last event's number when the read was asked for. */
      readonly issued?: number;
    }
  | {
      readonly kind: "record";
      readonly stage: "hash";
      readonly plan: ContentPlan;
      readonly bytes: Uint8Array;
      readonly mark?: EventMark;
    }
  | {
      readonly kind: "record";
      readonly stage: "stage";
      readonly plan: ContentPlan;
      readonly hash: ContentHash;
      readonly size: number;
      readonly mark?: EventMark;
    }
  | {
      readonly kind: "record";
      readonly stage: "delete-check";
      readonly path: VaultPath;
      readonly mark?: EventMark;
      /** Files the delete event is never the delete of (`PendingEvent.spares`). */
      readonly spares?: readonly FileId[];
      /** The event is the echo of the device's own removal (`PendingEvent.own`). */
      readonly own?: true;
      /** The path was in the synced set when the rules changed (`PendingEvent.madeInside`). */
      readonly madeInside?: true;
    }
  | {
      /**
       * A rename event that matches a move this device applied: its source is read before the
       * event is dropped as that move's late echo (FR-130).
       */
      readonly kind: "record";
      readonly stage: "rename-check";
      readonly mark?: EventMark;
      readonly path: VaultPath;
      readonly toPath: VaultPath;
      /**
       * The event's marks, kept for its recording (`PendingEvent.subject`, `wrote`, `vacated`,
       * `madeInside`, `madeOutside`).
       */
      readonly subject?: QueueFileRef;
      readonly wrote?: readonly FileId[];
      readonly vacated?: readonly VaultPath[];
      readonly madeInside?: true;
      readonly madeOutside?: MadeOutside;
    }
  | {
      /**
       * A folder rename with bound files under its source: the vault is listed before the folder
       * move is recorded, so a bound file whose local copy is absent from the folder's new place
       * is no member of it (owner decision Y of 2026-11-23, FR-119).
       */
      readonly kind: "record";
      readonly stage: "members-check";
      readonly mark?: EventMark;
      readonly path: VaultPath;
      readonly toPath: VaultPath;
      readonly except: readonly VaultPath[];
      readonly left: FileId | null;
      /** Files the device put under the folder after the event arrived (`PendingEvent.wrote`). */
      readonly wrote?: readonly FileId[];
      /** Paths the folder brought a file to that the file had left again (`PendingEvent.vacated`). */
      readonly vacated?: readonly VaultPath[];
      /** The folder's target was in the synced set when the rules changed (`PendingEvent.madeInside`). */
      readonly madeInside?: true;
      /** The folder's target was excluded when the rules changed (`PendingEvent.madeOutside`). */
      readonly madeOutside?: MadeOutside;
    };

export interface ScanJob {
  readonly kind: "scan";
  readonly stage: "list" | "hash";
  readonly listed: readonly VaultPath[];
  /** Bound files to hash, the one at `at` being the one in flight. */
  readonly files: readonly FileId[];
  readonly at: number;
  readonly absent: List<FileId>;
  readonly present: List<FileId>;
  readonly changed: List<VaultPath>;
  /** What the scan hashed at each bound file's path, for the creates it judges absent. */
  readonly hashes?: Shelf<VaultPath, readonly ContentHash[]>;
  /** Folders a rule change just included: a file found there at a missing file's path is new. */
  readonly included?: readonly VaultPath[];
  /** `VolatileWork.catchUpScan`, taken over when the scan started. */
  readonly catchUp?: true;
  /** Paths of files the scan found at a missing file's path after an inclusion. */
  readonly newFiles?: readonly VaultPath[];
}

/** Who started an intent, so its end continues the right work. */
export type IntentOrigin = "page" | "resume" | "fetch" | "outcome";

export interface IntentJob {
  readonly kind: "intent";
  readonly intentId: SafeCount;
  readonly stage:
    | "started"
    | "apply"
    | "probe"
    /** FR-125: a resumed move's target is read, to learn whether the move had landed. */
    | "probe-target"
    | "obstacle"
    | "finish"
    /** FR-125: torn content found by a resumed write is read, hashed and staged. */
    | "torn-read"
    | "torn-hash"
    | "torn-stage";
  readonly origin: IntentOrigin;
  /** The expectation that failed, kept while the source is probed. */
  readonly failure: Extract<IntentResult, { kind: "expectation-failed" }> | null;
  /** The torn bytes read, and their hash once known (FR-125). */
  readonly torn?: { readonly bytes: Uint8Array; readonly hash: ContentHash | null };
  /**
   * How many waiting vault events had reached the core when `vault-apply` was emitted: those
   * describe the vault before the intent was applied (FR-136).
   */
  readonly eventsBeforeApply?: number;
  /** The step a resumed intent may have applied before the crash (data-model 3.6). */
  readonly resumedStep?: number;
  /** What the resumed move's source holds, while its target is read. */
  readonly source?: ContentHash;
}

/**
 * A retry of every `waiting` group (machine-interface 5.3, step 1). Each member's source and target
 * is hashed in turn, then every group is decided at once.
 */
export interface WaitingRetryJob {
  readonly kind: "waiting-retry";
  readonly paths: readonly VaultPath[];
  readonly hashes: readonly (ContentHash | null)[];
}

/** One revision of a pull entry, as the device applies it. */
export type EntryRevision = PullPage["entries"][number]["revisions"][number];
export type EntryMember = PullPage["entries"][number]["members"][number];

export interface DownloadProgress {
  readonly file: FileId;
  readonly source: DownloadRequest["source"];
  /** The hash the bytes must have. Null when the current revision is read. */
  readonly expected: ContentHash | null;
  /** Attempts at this source, counting the one in progress. */
  readonly attempt: number;
  readonly offset: number;
  readonly parts: readonly Uint8Array[];
  readonly totalSize: number | null;
  readonly statedHash: ContentHash | null;
  readonly current: {
    readonly revision: RevisionRef;
    readonly path: VaultPath;
    readonly state: "live" | "deleted";
  } | null;
}

export type EntryJob =
  | {
      readonly kind: "entry";
      readonly stage: "local";
      readonly seq: Seq;
      readonly entryKind: PullPage["entries"][number]["kind"];
      readonly rev: EntryRevision;
    }
  | {
      /** A move's target path is being compared before the move is applied (rule 2a, FR-050). */
      readonly kind: "entry";
      readonly stage: "target";
      readonly seq: Seq;
      readonly entryKind: PullPage["entries"][number]["kind"];
      readonly rev: EntryRevision;
      /** What the file's own path held when the entry was compared, or null when absent. */
      readonly local: ContentHash | null;
    }
  | {
      readonly kind: "entry";
      /** `arrival`: the path the content goes to is compared before a write there is planned. */
      readonly stage: "download" | "verify" | "stage" | "arrival";
      readonly seq: Seq;
      readonly entryKind: PullPage["entries"][number]["kind"];
      readonly rev: EntryRevision;
      /** What the local file held when the entry was compared, or null when absent. */
      readonly local: ContentHash | null;
      readonly download: DownloadProgress;
      readonly bytes: Uint8Array | null;
    }
  | {
      readonly kind: "entry";
      readonly stage: "members";
      readonly seq: Seq;
      readonly members: readonly EntryMember[];
      readonly revisions: readonly EntryRevision[];
      /** Members still to hash, the first being the one in flight. */
      readonly remaining: readonly FileId[];
      readonly hashes: readonly (readonly [FileId, ContentHash | null])[];
    }
  | {
      /**
       * An entry names a file whose binding ended unproven (`Binding.unproven`). What stands at the
       * binding's path is read first (`startProof`).
       */
      readonly kind: "entry";
      readonly stage: "proof";
      readonly file: FileId;
    }
  | {
      /**
       * An entry gives a path in the synced set to a file whose own local copy the device moved
       * into an excluded folder. The copy is read first (decision H, `startCopy`).
       */
      readonly kind: "entry";
      readonly stage: "copy";
      readonly file: FileId;
    };

export type FetchJob =
  | { readonly kind: "fetch"; readonly stage: "local"; readonly file: FileId }
  | {
      readonly kind: "fetch";
      readonly stage: "download" | "verify" | "stage";
      readonly file: FileId;
      readonly local: ContentHash | null;
      readonly download: DownloadProgress;
      readonly bytes: Uint8Array | null;
    };

export interface UploadJob {
  readonly kind: "upload";
  readonly stage: "status" | "read" | "hash" | "chunk";
  readonly hash: ContentHash;
  readonly size: number | null;
  /** Chunk indexes still to send, the first being the one in progress. */
  readonly missing: readonly number[];
  readonly chunk: Uint8Array | null;
  readonly failures: number;
  /** Sessions asked for again after the server reported this one expired (FR-099). Absent is 0. */
  readonly restarts?: number;
}

/** The server's current revision of a file, as a stale resolution read it. */
export interface ResolvedCurrent {
  readonly revision: RevisionRef;
  readonly path: VaultPath;
  readonly bytes: Uint8Array;
}

/**
 * Resolving a `stale` operation (FR-035): read the frozen device side, fetch the current and the
 * base content, merge, validate, stage the merged content and replace the operation.
 */
export interface ResolveJob {
  readonly kind: "resolve";
  readonly stage:
    | "read"
    | "current"
    | "verify-current"
    | "base"
    | "verify-base"
    | "merge"
    | "validate"
    | "hash"
    | "stage";
  readonly operationId: OperationId;
  /** The frozen bytes the device side of the merge is made from. */
  readonly device: Uint8Array | null;
  readonly current: ResolvedCurrent | null;
  readonly base: Uint8Array | null;
  /** The download in progress, and the bytes it returned while they are verified. */
  readonly download: DownloadProgress | null;
  readonly bytes: Uint8Array | null;
  readonly merged: Uint8Array | null;
  /** The hash `hash-content` returned for the merged content. */
  readonly mergedHash: ContentHash | null;
}

/** An offer on its way to the server, kept while its content is uploaded (FR-025, FR-073). */
export interface PendingOffer {
  readonly operationId: OperationId;
  readonly path: VaultPath;
  readonly hash: ContentHash;
  readonly size: number;
  readonly fromQueuedOperation: boolean;
  /** The content came from the local file at `path`, so an outcome may bind or hold that file. */
  readonly local: boolean;
  /** For a local file, how many vault events were waiting when it was read (FR-136). */
  readonly eventsBeforeRead?: number;
}

/**
 * The volatile part of a cold-start reconcile (machine-interface section 5.6). Everything here is
 * rebuilt after a crash from `ColdStartProgress`, the bindings and the local files.
 */
export interface ReconcileWork {
  /** The cold-start ID is recorded for this entry into the reconcile (FR-062, FR-068). */
  readonly recorded: boolean;
  /**
   * The signed form of `ColdStartProgress.beganUnder`, from the begin response. Every later
   * request of the reconcile carries it, and the finish step records it as the device's epoch
   * (FR-072). It is not durable: after a crash the device sends begin again with the same
   * cold-start ID, and the server answers from its record (FR-062, SP-125). A trigger that starts the
   * reconcile again carries it until the new cold-start ID is recorded, so that entry names the
   * epoch the last one began under.
   */
  readonly signedEpoch: SignedEpoch | null;
  /** A rejection, a lost connection or a failed transfer: nothing is sent until the retry timer. */
  readonly paused: boolean;
  /** A retry timer is to be scheduled when the lane is idle. */
  readonly timerDue: boolean;
  /** The local files, listed once the whole manifest is read. */
  readonly listed: readonly VaultPath[] | null;
  /** How many listed files have been compared with the manifest. */
  readonly compared: number;
  /** Local files whose content must be offered (FR-066, FR-071). */
  readonly candidates: Line<VaultPath>;
  readonly offer: PendingOffer | null;
  /** Offers held back while the rules read during the reconcile exclude their folders (FR-066). */
  readonly parked?: readonly PendingOffer[];
  /** Manifest files this pass could not download; they stay `needsCurrent` (FR-049, FR-066). */
  readonly tried: readonly FileId[];
}

export type ColdStartJob =
  | { readonly kind: "cold-start"; readonly stage: "list" }
  | {
      readonly kind: "cold-start";
      readonly stage: "compare";
      readonly path: VaultPath;
      /** How many vault events were waiting when the read was emitted (FR-136). */
      readonly eventsBefore?: number;
    }
  | {
      readonly kind: "cold-start";
      readonly stage: "offer-read";
      readonly path: VaultPath;
      /** How many vault events were waiting when the read was emitted (FR-136). */
      readonly eventsBefore?: number;
    }
  | {
      readonly kind: "cold-start";
      readonly stage: "offer-hash";
      readonly path: VaultPath;
      readonly bytes: Uint8Array;
      readonly eventsBefore?: number;
    }
  | {
      readonly kind: "cold-start";
      readonly stage: "offer-stage";
      readonly offer: PendingOffer;
    }
  | {
      readonly kind: "cold-start";
      readonly stage: "excluded-offer";
      readonly offer: PendingOffer;
    }
  | {
      readonly kind: "cold-start";
      readonly stage: "frozen-read";
      readonly operationId: OperationId;
    }
  | { readonly kind: "cold-start"; readonly stage: "download-check"; readonly file: FileId }
  | {
      readonly kind: "cold-start";
      readonly stage: "download" | "download-verify" | "download-stage";
      readonly file: FileId;
      /** What the path held when it was checked: absent, or content the server already holds. */
      readonly expected: ContentHash | "absent";
      readonly download: DownloadProgress;
      readonly bytes: Uint8Array | null;
    }
  | {
      readonly kind: "cold-start";
      readonly stage: "apply";
      readonly intentId: SafeCount;
      /** How many vault events were waiting when a download's write was emitted (FR-136). */
      readonly eventsBeforeApply?: number;
    };

export type Job =
  | EffectsJob
  | RecordJob
  | ScanJob
  | IntentJob
  | WaitingRetryJob
  | EntryJob
  | FetchJob
  | UploadJob
  | ResolveJob
  | ColdStartJob
  | HeldRemovalJob;

/** A pull page being applied. Entries are applied in order, one at a time (FR-049). */
export interface PageWork {
  readonly page: PullPage;
  /** The next entry to apply. */
  readonly index: number;
  /** The next revision of that entry to apply. */
  readonly target: number;
  /** A failure to apply stops the page, so the cursor does not advance (FR-049). */
  readonly aborted: boolean;
  /**
   * Rule 2 sent one revision back to have its local content recorded. `position` is the queue
   * position a recording would take, so a retry that finds no item from there on knows nothing
   * was recorded and decides the entry without rule 2 (machine-interface 5.5).
   */
  readonly recording?: {
    readonly index: number;
    readonly target: number;
    readonly position: number;
  };
}

/** A folder move whose members span pages (FR-054). */
export interface FolderPartial {
  readonly seq: Seq;
  readonly members: readonly EntryMember[];
  readonly revisions: readonly EntryRevision[];
  readonly memberOffset: number;
  /** Every member has arrived, and the entry is applied again after its changes are recorded. */
  readonly complete: boolean;
}

export interface DeviceState {
  readonly settings: DeviceSettings;
  readonly phase: DevicePhase;
  readonly nextEffectId: number;
  readonly outbox: readonly PlannedDeviceEffect[];
  readonly inFlight: EffectTicket | null;
  readonly capabilities: CapabilitiesState;
  /** The mirror of durable state, null until it is loaded. */
  readonly store: DeviceStoreSnapshot | null;
  readonly awaiting: Awaiting | null;
  readonly reply: ReplyTimer;
  /** A matched response that arrived while the lane was busy. */
  readonly pendingResponse: Response | null;
  readonly work: VolatileWork;
  readonly events: readonly PendingEvent[];
  /** Delete events kept until the intent step touching their path settles (FR-130, FR-144). */
  readonly kept: readonly VaultPath[];
  /** Moves this device applied whose rename echo may still arrive (FR-130). */
  readonly ownMoves: readonly OwnMove[];
  /**
   * Removals this device applied to the vault itself whose delete event has not reached the core
   * yet, one entry a removal (FR-144, INV-3; `noteOwnRemoval`). The next delete event at such a
   * path is that removal's echo and is marked as it arrives (`PendingEvent.own`). Volatile: the
   * platform's pending events do not outlive a crash.
   */
  readonly ownRemoves: readonly OwnRemoval[];
  /**
   * The paths in `kept` whose kept delete event is only the echo of the device's own removal
   * (`PendingEvent.own`). A user's delete kept at the same path takes the path out. Absent means
   * none.
   */
  readonly keptOwn?: readonly VaultPath[];
  /**
   * The paths in `kept` whose kept delete event is marked as not the delete of certain files
   * (`PendingEvent.spares`), with those files. The mark goes with the event while it is kept and
   * when it is put back (`keepDelete`, `releaseKept`). A delete with no mark kept at the same path
   * takes the path out. Absent means none. Volatile.
   */
  readonly keptSpares?: readonly KeptSpares[];
  readonly job: Job | null;
  readonly page: PageWork | null;
  readonly folder: FolderPartial | null;
  readonly lastError: string | null;
  readonly lastNote: StepNote | null;
  /** The status last reported through `report-status` (FR-107). Absent before the first report. */
  readonly reported?: DeviceStatus | null;
  /** The server's capabilities, for a device with several versions (FR-094). Volatile. */
  readonly serverCapabilities?: ServerCapabilitiesState | null;
  /** The seen map (data-model 3.11). Absent until the store is loaded. Volatile. */
  readonly shadow?: Shadow;
  /** The marks of the delete events in `kept`. */
  readonly keptMarks?: readonly { readonly path: VaultPath; readonly mark: EventMark }[];
}

/** The files a delete event kept at `path` is marked as sparing (`DeviceState.keptSpares`). */
export interface KeptSpares {
  readonly path: VaultPath;
  readonly files: readonly FileId[];
}

/** A queued create recorded absent (`QueueItem.foundAbsent`), with the path it is absent from. */
export interface AbsentCreate {
  readonly operationId: OperationId;
  readonly path: VaultPath;
}
