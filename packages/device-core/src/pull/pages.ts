/**
 * Pull pages (FR-013, FR-048, FR-049, FR-054).
 *
 * A page is processed only if its start equals the cursor in epoch, sequence and history check.
 * A page whose start has the cursor's sequence but another epoch or check, or a head below the
 * durable seen position in the same epoch, means the server's history is not the one the device
 * followed: the device applies nothing and runs a cold-start reconcile. Any other page is
 * discarded. Before applying any entry the device commits `seen` raised to the page's head, and it
 * saves the cursor only at the end of a fully processed page.
 */
import type { JournalPosition, PullPage, VaultPath } from "@obsidockd/protocol";
import {
  changeWork,
  commitEffect,
  followWith,
  ignored,
  isLive,
  runEffects,
  storeOf,
} from "../core.js";
import { Draft } from "../mirror.js";
import { leftoversPassed } from "../queue/leftovers.js";
import { endOfferedCopies } from "../queue/record.js";
import { rowsThat } from "../row-index.js";
import type { DeviceState, EntryRevision, PageWork } from "../state.js";
import { BINDINGS, bindingOfFile } from "../tables.js";
import { applyNote, entryTargets, isNote, startEntry } from "./apply-entry.js";
import { startFolderMove } from "./folder-move.js";
import { startCopy } from "./leave-synced-set.js";
import { endOfTombstone } from "./tombstone.js";
import { startProof } from "./unproven.js";

export function samePosition(a: JournalPosition, b: JournalPosition): boolean {
  return a.seq === b.seq && a.epoch === b.epoch && a.check === b.check;
}

/** A matched pull page arrived. */
export function handlePullPage(state: DeviceState, page: PullPage): DeviceState {
  const store = storeOf(state);
  const sync = store.state;
  const settled: DeviceState = { ...state, awaiting: null };
  // FR-017: a page under another epoch is not applied.
  if (sync.epoch === null || page.epoch !== sync.epoch.epoch) {
    return ignored({ ...settled, lastError: "epoch-differs" }, "epoch-differs");
  }
  const cursor = sync.cursor;
  const seen = sync.seen;
  const forked =
    cursor !== null &&
    page.start.seq === cursor.seq &&
    (page.start.epoch !== cursor.epoch || page.start.check !== cursor.check);
  const behind = seen !== null && page.head.epoch === seen.epoch && page.head.seq < seen.seq;
  if (forked || behind) return followWith(settled, { kind: "cold-start", cause: "positions" });
  if (cursor !== null && !samePosition(page.start, cursor)) {
    return ignored(settled, "page-start-differs");
  }
  const draft = new Draft(store);
  const raised = seen === null || page.head.epoch !== seen.epoch || page.head.seq > seen.seq;
  // The page answers the pull, so it is no longer outstanding (FR-014). A push result clears its
  // push the same way. A crash before the page is applied loses nothing: a device pulls on start.
  const answered = sync.outstanding?.kind === "pull";
  if (raised || answered) {
    draft.setState({
      ...sync,
      ...(raised ? { seen: page.head } : {}),
      ...(answered ? { outstanding: null } : {}),
    });
  }
  const work: PageWork = { page, index: 0, target: 0, aborted: false };
  // FR-049: a failed fetch of the current revision is tried again on each later sync.
  const synced = changeWork(settled, { fetchFailed: [], scanWaitsForPage: undefined });
  // FR-013: `seen` is durable before any entry of the page is applied.
  return runEffects({ ...synced, page: work }, commitEffect(draft.transaction()));
}

function nextEntryRevisions(work: PageWork): readonly EntryRevision[] {
  for (let index = work.index; index < work.page.entries.length; index++) {
    const entry = work.page.entries[index];
    if (entry === undefined || isNote(entry)) continue;
    if (entry.kind === "folder-move") return entry.revisions;
    const targets = entryTargets(entry).slice(index === work.index ? work.target : 0);
    if (targets.length > 0) return targets;
  }
  return [];
}

/**
 * Rule 0 while a change of the selective-sync rules is unread (user-choices seed 141): a waiting save that
 * may be recorded only under the new rules concerns a file of the page's next entry, at the path the
 * device has it or the one the entry gives it. The rules are then read before the entry is applied, so
 * a save is recorded where the user made it and not after the entry moved its file.
 */
export function awaitsRules(state: DeviceState): boolean {
  const work = state.page;
  const { stale, reading } = state.capabilities;
  if (work === null || work.aborted || !stale || reading) return false;
  const revisions = nextEntryRevisions(work);
  if (revisions.length === 0) return false;
  const named = new Set<VaultPath>();
  const bindings = storeOf(state).bindings;
  for (const rev of revisions) {
    if (rev.state === "live") named.add(rev.path);
    const binding = bindingOfFile(bindings, rev.file);
    if (binding !== undefined && isLive(binding)) named.add(binding.path);
  }
  const meets = (path: VaultPath): boolean => named.has(path);
  return state.events.some(
    (event) => (event.kind === "create" || event.kind === "modify") && meets(event.path),
  );
}

/**
 * Applies the next entry, or finishes the page. Called whenever the lane is idle, no event waits
 * and a page is in progress.
 */
export function continuePage(state: DeviceState): DeviceState {
  let current = state;
  while (current.page !== null && current.job === null && current.outbox.length === 0) {
    const work: PageWork = current.page;
    if (work.aborted) return { ...current, page: null };
    const entries = work.page.entries;
    const entry = entries[work.index];
    if (entry === undefined) return finishPage(current);
    if (entry.kind === "folder-move") {
      const continuation = work.page.continuation;
      const partial =
        current.folder !== null && current.folder.seq === entry.seq ? current.folder : null;
      const members =
        partial?.complete === true
          ? partial.members
          : [...(partial?.members ?? []), ...entry.members];
      const revisions =
        partial?.complete === true
          ? partial.revisions
          : [...(partial?.revisions ?? []), ...entry.revisions];
      const next: PageWork = { ...work, index: work.index + 1, target: 0 };
      if (
        continuation !== null &&
        continuation.seq === entry.seq &&
        work.index === entries.length - 1
      ) {
        // FR-054: more members follow on a continuation page. Nothing is applied yet.
        current = {
          ...current,
          page: next,
          folder: {
            seq: entry.seq,
            members,
            revisions,
            memberOffset: continuation.memberOffset,
            complete: false,
          },
        };
        continue;
      }
      const folderProof = startProof(current, entry.seq, revisions);
      if (folderProof !== null) return folderProof;
      // The entry is started again once the copy is read: the page stays at it.
      const folderCopy = startCopy(current, entry.seq, revisions);
      if (folderCopy !== null) return folderCopy;
      current = startFolderMove(
        { ...current, page: next, folder: null },
        entry.seq,
        members,
        revisions,
      );
      continue;
    }
    if (isNote(entry)) {
      // Rules 1a and 1b: the entry carries no revision and is applied as a whole.
      current = applyNote(
        { ...current, page: { ...work, index: work.index + 1, target: 0 } },
        entry,
      );
      continue;
    }
    const targets = entryTargets(entry);
    const rev = targets[work.target];
    if (rev === undefined) {
      current = { ...current, page: { ...work, index: work.index + 1, target: 0 } };
      continue;
    }
    const proof = startProof(current, entry.seq, [rev]);
    if (proof !== null) return proof;
    const copy = startCopy(current, entry.seq, [rev]);
    if (copy !== null) return copy;
    current = startEntry({ ...current, page: { ...work, target: work.target + 1 } }, entry, rev);
  }
  return current;
}

/**
 * Every entry is applied. The cursor moves to the page's end in one commit (FR-049). A page that
 * ends inside a folder move saves nothing: its continuation is pulled at once (FR-054, FR-123).
 */
function finishPage(state: DeviceState): DeviceState {
  const work = state.page as PageWork;
  const page = work.page;
  const done: DeviceState = { ...state, page: null };
  if (page.continuation !== null) return changeWork(done, { pullDue: true });
  const store = storeOf(state);
  const draft = new Draft(store);
  const sync = draft.state;
  const atHead = !page.more && samePosition(page.end, page.head);
  draft.setState({
    ...sync,
    cursor: page.end,
    lastPull: { atHead, epoch: page.epoch },
  });
  // A leftover local file ends once the entry backing its end has reached the device (INV-3).
  leftoversPassed(draft, page.end.seq);
  // FR-073: an offered-copy record ends once its copy's file has a binding, or the cursor reaches the
  // position the answer was read at.
  endOfferedCopies(
    draft,
    (record) => draft.binding(record.copy.file) !== null || page.end.seq >= record.through,
  );
  // A tombstone ends once the cursor passes its delete (data-model 3.2). Content at a path a
  // refusal item stood for was not recorded (decision AV), so it is read again.
  const recheck: VaultPath[] = [];
  for (const binding of rowsThat(store.bindings, BINDINGS, "tombstone")) {
    const end = page.end.seq;
    const passed =
      binding.appliedSeq <= end &&
      binding.heldContentSeq <= end &&
      (binding.lastAck === null || binding.lastAck.seq <= end);
    if (!passed) continue;
    draft.removeBinding(binding.fileId);
    // No entry named the file up to here: the server does not have it, and what its offer left at
    // its path is the user's own file (`unproven`).
    if (binding.unproven === true) recheck.push(binding.path);
    recheck.push(...endOfTombstone(draft, store.queue, binding));
  }
  const next = changeWork(
    {
      ...done,
      events: [...done.events, ...recheck.map((path) => ({ kind: "modify" as const, path }))],
    },
    {
      // FR-057, FR-123: a page that states more entries remain makes the continuation due now.
      pullDue: page.more || state.work.pullDue,
    },
  );
  return runEffects(next, commitEffect(draft.transaction()));
}
