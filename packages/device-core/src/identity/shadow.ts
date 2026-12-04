/**
 * The seen map and the stamps as the device keeps them (data-model 3.11). They say what a user's
 * delete event deleted (`deleteSays`), whether a rename a reconcile drops moved the file bound at
 * its source (`stampedFrom`), and which files a rename moved on from where an earlier one had put
 * them (`stampedMoves`). Every other decision is only compared with them, for an observer the
 * configuration names.
 */
import type {
  ContentHash,
  DeviceStoreSnapshot,
  DeviceTransaction,
  ExpectedContent,
  FileId,
  IntentResult,
  LocalFileInfo,
  LocalId,
  QueueItem,
  SelectiveSyncRules,
  VaultIntent,
  VaultPath,
} from "@obsidockd/protocol";
import type { PlannedDeviceEffect } from "../effects.js";
import { applyTransaction } from "../mirror.js";
import {
  createKey,
  fileKey,
  lastItemOn,
  localPathOfCreate,
  queuedCreatesAt,
} from "../queue/base-resolution.js";
import { rowsBy } from "../row-index.js";
import type { DeviceState, PendingEvent } from "../state.js";
import { bindingOfFile, hasMissingItem, MISSING, queuedItem } from "../tables.js";
import {
  type Link,
  linkOf,
  mintAtLoad,
  type ReadAs,
  seenFromRows,
  withLocals,
} from "./local-ids.js";
import type { Decision, EventMark, Named, RulesVersion } from "./observer.js";
import {
  begin,
  broughtBy,
  decideDelete,
  decideEcho,
  end,
  isUsers,
  knowsStanding,
  listed,
  listing,
  merged,
  mint,
  NOTHING_SEEN,
  type OwnStep,
  processed,
  type Resolved,
  receive,
  type Seen,
  type SeenEvent,
  tainted,
} from "./seen-map.js";
import { EMPTY_SHELF, type Shelf, shelve } from "./shelf.js";

/** What the device keeps of them while it runs. Absent until the store is loaded. */
export interface Shadow {
  readonly seen: Seen;
  readonly readAs: ReadAs;
  /** Files the device's own write put in the vault, until their binding names the local file. */
  readonly written: Shelf<FileId, LocalId>;
  /** How many times the rules the device read differed from the ones before. */
  readonly rulesVersion: number;
  /** A listing of this run has corrected the map. */
  readonly scanned: boolean;
  /** The local IDs an old store's rows got as it was loaded, until a commit stores them. */
  readonly unwritten?: DeviceTransaction;
}

const NEW: Named = { kind: "new" };

function asNamed(rows: DeviceStoreSnapshot, local: LocalId): Named {
  const link = linkOf(rows, local);
  return link.kind === "unlinked" ? NEW : link;
}

function sameNamed(a: Named, b: Named): boolean {
  if (a.kind === "file" && b.kind === "file") return a.file === b.file;
  if (a.kind === "queued" && b.kind === "queued") return a.operationId === b.operationId;
  return a.kind === b.kind;
}

function sameFiles(a: readonly Named[], b: readonly Named[]): boolean {
  const known = (list: readonly Named[]): Named[] => list.filter((x) => x.kind !== "new");
  const [left, right] = [known(a), known(b)];
  return left.length === right.length && left.every((x) => right.some((y) => sameNamed(x, y)));
}

function eventOf(event: PendingEvent): SeenEvent {
  return event.kind === "rename"
    ? { kind: "rename", path: event.path, toPath: event.toPath }
    : { kind: event.kind, path: event.path };
}

function rulesVersion(state: DeviceState, shadow: Shadow): RulesVersion {
  const { rules, reading, stale } = state.capabilities;
  return rules === null || reading || stale ? "unread" : shadow.rulesVersion;
}

// Starting.

/**
 * The store is loaded: the rows say which local file is where, and the waiting events are counted. An
 * old store's rows get their local IDs, and the first commit stores them.
 */
export function startShadow(
  loaded: DeviceState,
  standing: (path: VaultPath) => Named = () => NEW,
): DeviceState {
  const standingLink = (path: VaultPath): Link => {
    const named = standing(path);
    return named.kind === "new" ? { kind: "unlinked" } : named;
  };
  const locals = loaded.store === null ? null : mintAtLoad(loaded.store, standingLink);
  const rows =
    loaded.store === null || locals === null
      ? loaded.store
      : applyTransaction(loaded.store, locals);
  const state: DeviceState = { ...loaded, store: rows };
  const shadow: Shadow = {
    seen: rows === null ? NOTHING_SEEN : seenFromRows(rows, standingLink),
    readAs: EMPTY_SHELF,
    written: EMPTY_SHELF,
    rulesVersion: 0,
    scanned: false,
    ...(locals === null ? {} : { unwritten: locals }),
  };
  const { rules } = state.capabilities;
  if (rules !== null) state.settings.identity?.rules(0, rules);
  let next: DeviceState = { ...state, shadow, events: [] };
  for (const event of state.events) {
    const [counted, marked] = stampArrival(next, event, null);
    next = { ...counted, events: [...counted.events, marked] };
  }
  return next;
}

// Arrival.

/** Rule 7a: the one missing file that a modify shows back while a gap is still being scanned for. */
function returning(state: DeviceState, path: VaultPath): LocalId | null {
  const { store } = state;
  if (store === null) return null;
  const catchingUp =
    state.work.catchUpScan === true || (state.job?.kind === "scan" && state.job.catchUp === true);
  if (!catchingUp) return null;
  return missingAt(store, path);
}

/** Decision F2: the local ID of exactly one file reported missing at `path`, with no create there. */
function missingAt(store: DeviceStoreSnapshot, path: VaultPath): LocalId | null {
  const there = rowsBy(store.missing, MISSING, "path", path).filter((m) => m.holdId === null);
  const [only] = there;
  if (there.length !== 1 || only === undefined) return null;
  const created = queuedCreatesAt(store.queue, path).some(
    (q) => lastItemOn(store.queue, createKey(q.operationId))?.kind !== "delete",
  );
  if (created) return null;
  return bindingOfFile(store.bindings, only.fileId)?.local ?? null;
}

/** A vault event reaches the core. It is returned with its mark. */
export function stampArrival(
  state: DeviceState,
  event: PendingEvent,
  today: Named | null,
): readonly [DeviceState, PendingEvent] {
  const { shadow, store } = state;
  const observer = state.settings.identity;
  if (shadow === undefined) return [state, event];
  const { paths } = state.settings;
  const plain = eventOf(event);
  const [seen, n, stamp] = receive(shadow.seen, paths, plain, {
    returning: (path) => returning(state, path),
  });
  const rules = rulesVersion(state, shadow);
  if (observer !== undefined) {
    const names =
      stamp.kind === "local" && store !== null ? asNamed(store, merged(seen, stamp.local)) : null;
    observer.stamped({ n, event: plain, stamp, rules, today, names });
  }
  return [
    { ...state, shadow: { ...shadow, seen } },
    { ...event, mark: { n, stamp, rules, ...(shadow.scanned ? {} : { gap: true as const }) } },
  ];
}

/** The mark of an event, for one the device makes of it. */
export function markOf(event: { readonly mark?: EventMark }): { readonly mark?: EventMark } {
  return event.mark === undefined ? {} : { mark: event.mark };
}

function withResolved(state: DeviceState, resolved: readonly Resolved[]): DeviceState {
  if (resolved.length === 0) return state;
  const observer = state.settings.identity;
  const stamps = new Map(resolved.map((r) => [r.n, r.stamp] as const));
  for (const { n, stamp } of resolved) observer?.resolved(n, stamp);
  const remark = <T extends { readonly mark?: EventMark }>(one: T): T => {
    const stamp = one.mark === undefined ? undefined : stamps.get(one.mark.n);
    return one.mark === undefined || stamp === undefined
      ? one
      : { ...one, mark: { ...one.mark, stamp } };
  };
  const now = new Map<PendingEvent, PendingEvent>();
  const events = state.events.map((event) => {
    const marked = remark(event);
    if (marked !== event) now.set(event, marked);
    return marked;
  });
  // The events received before a change of the rules are known by the objects kept (data-model 3.10).
  const received = state.capabilities.receivedBefore;
  const capabilities =
    received === undefined || now.size === 0
      ? state.capabilities
      : { ...state.capabilities, receivedBefore: received.map((e) => now.get(e) ?? e) };
  const { job, keptMarks } = state;
  return {
    ...state,
    events,
    capabilities,
    ...(keptMarks === undefined ? {} : { keptMarks: keptMarks.map(remark) }),
    ...(job !== null && job.kind === "record" ? { job: remark(job) } : {}),
  };
}

// The device's own steps, reads and commits.

function bytes(expected: ExpectedContent): ContentHash | null {
  return expected === "absent" ? null : expected;
}

/** The step an intent applies now, as it changes the vault, or null when it changes nothing there. */
function stepOf(state: DeviceState, intent: VaultIntent): readonly [DeviceState, OwnStep] | null {
  const { shadow, store } = state;
  if (shadow === undefined || store === null) return null;
  const localOf = (file: FileId | null | undefined, at: VaultPath): readonly [Seen, LocalId] => {
    const bound = file == null ? null : (bindingOfFile(store.bindings, file)?.local ?? null);
    if (bound !== null) return [shadow.seen, bound];
    const there = file === null || file === undefined ? shadow.seen.at.get(at) : undefined;
    return there === undefined ? mint(shadow.seen) : [shadow.seen, there];
  };
  const done = (seen: Seen, step: OwnStep): readonly [DeviceState, OwnStep] => [
    { ...state, shadow: { ...shadow, seen } },
    step,
  ];
  if (intent.steps !== null) {
    const step = intent.steps[intent.nextStep];
    if (step === undefined || step.state === "done" || step.state === "deferred") return null;
    const [seen, local] = localOf(step.fileId, step.fromPath);
    const empty = step.expectedTarget === "absent";
    const hash = bytes(step.expectedSource);
    if (step.state === "discard") return null;
    if (step.state === "at-temporary") {
      return done(seen, { local, vacates: null, puts: { path: step.toPath, empty, hash } });
    }
    const gone = { path: step.fromPath, echo: "delete" } as const;
    if (step.temporaryPath !== null) return done(seen, { local, vacates: gone, puts: null });
    const onto = { path: step.toPath, empty, hash };
    return done(seen, {
      local,
      vacates: empty ? { path: step.fromPath, echo: "rename" } : gone,
      puts: onto,
    });
  }
  const { path, toPath, action } = intent;
  const [seen, local] = localOf(intent.fileId, path);
  const empty = intent.expectedTarget === "absent";
  if (action === "remove" || action === "remove-held") {
    return done(seen, { local, vacates: { path, echo: "delete" }, puts: null });
  }
  if (action === "write" && (toPath === null || toPath === path)) {
    const puts = { path, empty: intent.expectedSource === "absent", hash: intent.contentHash };
    return done(seen, { local, vacates: null, puts });
  }
  if (toPath === null || toPath === path) return null;
  if (action === "write") {
    const echo = intent.expectedSource === "absent" ? "perhaps-delete" : "delete";
    const puts = { path: toPath, empty, hash: intent.contentHash };
    return done(seen, { local, vacates: { path, echo }, puts });
  }
  const puts = { path: toPath, empty, hash: bytes(intent.expectedSource) };
  return done(seen, { local, vacates: { path, echo: empty ? "rename" : "delete" }, puts });
}

/** `tx` with the rows of `unwritten` it does not put or remove itself, as they are now. */
function alsoPut(
  store: DeviceStoreSnapshot,
  tx: DeviceTransaction,
  unwritten: DeviceTransaction,
): DeviceTransaction {
  const files = new Set((unwritten.putBindings ?? []).map((b) => b.fileId));
  for (const b of tx.putBindings ?? []) files.delete(b.fileId);
  for (const id of tx.removeBindings ?? []) files.delete(id);
  const creates = new Set((unwritten.putQueue ?? []).map((q) => q.operationId));
  for (const q of tx.putQueue ?? []) creates.delete(q.operationId);
  for (const id of tx.removeQueue ?? []) creates.delete(id);
  const putBindings = store.bindings.filter((b) => files.has(b.fileId));
  const putQueue = store.queue.filter((q) => creates.has(q.operationId));
  return {
    ...tx,
    ...(putBindings.length === 0
      ? {}
      : { putBindings: [...putBindings, ...(tx.putBindings ?? [])] }),
    ...(putQueue.length === 0 ? {} : { putQueue: [...putQueue, ...(tx.putQueue ?? [])] }),
  };
}

/** An effect leaves: a commit with the local IDs of its rows, a step, or a look at the vault. */
export function shadowLeaving(
  state: DeviceState,
  effect: PlannedDeviceEffect,
): readonly [DeviceState, PlannedDeviceEffect] {
  const { shadow, store } = state;
  if (shadow === undefined || store === null) return [state, effect];
  switch (effect.kind) {
    case "device-commit": {
      const { unwritten, ...kept } = shadow;
      const [named, seen] = withLocals(
        store,
        effect.transaction,
        shadow.seen,
        shadow.readAs,
        shadow.written,
      );
      const transaction = unwritten === undefined ? named : alsoPut(store, named, unwritten);
      return [
        { ...state, shadow: { ...kept, seen } },
        { ...effect, transaction },
      ];
    }
    case "vault-apply": {
      const step = stepOf(state, effect.intent);
      if (step === null) return [state, effect];
      const [next, own] = step;
      const seen = begin((next.shadow as Shadow).seen, own);
      return [{ ...next, shadow: { ...(next.shadow as Shadow), seen } }, effect];
    }
    case "vault-read":
    case "vault-hash": {
      const at = shadow.seen.at.get(effect.path) ?? null;
      const readAs = shelve(shadow.readAs, effect.path, at);
      return [{ ...state, shadow: { ...shadow, readAs } }, effect];
    }
    case "vault-list":
      return [{ ...state, shadow: { ...shadow, seen: listing(shadow.seen) } }, effect];
    default:
      return [state, effect];
  }
}

/** The result of a `vault-apply`, before the job sees it. */
export function shadowApplied(state: DeviceState, result: unknown): DeviceState {
  const { shadow } = state;
  if (shadow === undefined) return state;
  const kind = (result as IntentResult | null)?.kind;
  const done = kind === "applied" || kind === "already-applied";
  const open = shadow.seen.open.find((o) => o.of.kind === "step");
  const [seen, resolved] = end(shadow.seen, state.settings.paths, done, kind === "applied");
  let { written } = shadow;
  const { job, store } = state;
  if (done && open?.of.kind === "step" && job !== null && store !== null && "intentId" in job) {
    const intent = store.intents.find((i) => i.intentId === job.intentId);
    const file = intent?.steps?.[intent.nextStep]?.fileId ?? intent?.fileId ?? null;
    if (file !== null) written = shelve(written, file, open.of.step.local);
  }
  return withResolved({ ...state, shadow: { ...shadow, seen, written } }, resolved);
}

/** A listing arrives. A scan's and a reconcile's correct the map; another says nothing of it. */
export function shadowListed(state: DeviceState, files: readonly LocalFileInfo[]): DeviceState {
  const { shadow, store, job } = state;
  if (shadow === undefined || store === null) return state;
  const scan = job?.kind === "scan";
  if (!scan && !(job?.kind === "cold-start" && job.stage === "list")) {
    return { ...state, shadow: { ...shadow, seen: { ...shadow.seen, sinceListing: null } } };
  }
  const { paths } = state.settings;
  const steps = new Set<VaultPath>();
  for (const intent of store.intents) {
    if (intent.waiting || intent.awaitingCopy) continue;
    steps.add(intent.path);
    if (intent.toPath !== null) steps.add(intent.toPath);
    for (const step of intent.steps ?? []) steps.add(step.fromPath).add(step.toPath);
  }
  const catchUp = scan && job.catchUp === true;
  const seen = listed(
    shadow.seen,
    paths,
    files.map((f) => f.path),
    (path) => steps.has(path) || tainted(shadow.seen, paths, path),
    (path) => (catchUp ? missingAt(store, path) : null),
  );
  return { ...state, shadow: { ...shadow, seen, scanned: true } };
}

/** The rules were read. */
export function shadowRules(state: DeviceState, before: SelectiveSyncRules | null): DeviceState {
  const { shadow } = state;
  const { rules } = state.capabilities;
  if (shadow === undefined || rules === null) return state;
  const same =
    before !== null &&
    before.excludedFolders.length === rules.excludedFolders.length &&
    before.excludedFolders.every((f) => rules.excludedFolders.includes(f));
  if (same) return state;
  const version = shadow.rulesVersion + 1;
  state.settings.identity?.rules(version, rules);
  return { ...state, shadow: { ...shadow, rulesVersion: version } };
}

// Comparing.

function report(
  state: DeviceState,
  mark: EventMark | undefined,
  fields: Pick<Decision, "site" | "event" | "today" | "says" | "todayNote" | "saysNote"> &
    Partial<Pick<Decision, "locals" | "present" | "same" | "at">>,
): void {
  if (state.store === null) return;
  state.settings.identity?.decided({
    rows: state.store,
    at: fields.at ?? null,
    n: mark?.n ?? null,
    stamp: mark?.stamp ?? null,
    rules: mark?.rules ?? null,
    locals: fields.locals ?? [],
    same: fields.same ?? sameFiles(fields.today, fields.says),
    present: fields.present ?? null,
    site: fields.site,
    event: fields.event,
    today: fields.today,
    says: fields.says,
    todayNote: fields.todayNote,
    saysNote: mark?.gap === true ? `${fields.saysNote} gap` : fields.saysNote,
  });
}

/** The commit `after` planned beyond what was planned `before`, if it planned one. */
function plannedCommit(before: DeviceState, after: DeviceState): DeviceTransaction | null {
  for (const effect of after.outbox.slice(before.outbox.length)) {
    if (effect.kind === "device-commit") return effect.transaction;
  }
  return null;
}

function refOf(item: QueueItem): Named {
  const { target } = item;
  if (target.kind === "file") return { kind: "file", file: target.file };
  if (target.kind === "queued") return target;
  return NEW;
}

/** The files a commit did something else about than queue a delete or a move. */
function actedOn(tx: DeviceTransaction | null): Named[] {
  const out: Named[] = [];
  const file = (id: FileId): void => {
    out.push({ kind: "file", file: id });
  };
  for (const m of tx?.putMissing ?? []) file(m.fileId);
  for (const e of tx?.putExclusions ?? []) file(e.fileId);
  for (const id of tx?.removeBindings ?? []) file(id);
  for (const q of tx?.putQueue ?? []) {
    if (q.kind !== "create" || q.foundAbsent !== true) continue;
    out.push({ kind: "queued", operationId: q.operationId });
  }
  return out;
}

/** Today's code did what its rules of exclusion say, about the very files the stamp names. */
function byPolicy(tx: DeviceTransaction | null, today: readonly Named[], says: readonly Named[]) {
  const acted = actedOn(tx);
  const names = (list: readonly Named[], one: Named): boolean =>
    list.some((x) => sameNamed(x, one));
  return (
    says.length > 0 &&
    says.every((x) => names(acted, x) || names(today, x)) &&
    today.every((x) => names(says, x))
  );
}

function notesOf(tx: DeviceTransaction | null): string {
  if (tx === null) return "nothing";
  const out: string[] = [];
  for (const q of tx.putQueue ?? []) out.push(q.movedOutOfSyncedSet ? `${q.kind}-out` : q.kind);
  if ((tx.putMissing ?? []).length > 0) out.push("missing");
  if ((tx.putExclusions ?? []).length > 0) out.push("excluded");
  if ((tx.putBindings ?? []).length > 0) out.push("bound");
  return out.length === 0 ? "nothing" : out.join(" ");
}

/** A save is about to be recorded: `plan` is what today's code reads it for, null for nothing. */
export function saveStarted(
  state: DeviceState,
  event: PendingEvent,
  plan: { readonly path: VaultPath; readonly today: Named } | null,
): void {
  const { shadow, store } = state;
  if (shadow === undefined || store === null || state.settings.identity === undefined) return;
  const { mark } = event;
  const today = plan === null ? [] : [plan.today];
  const todayNote = plan === null ? "withheld" : "read";
  if (mark === undefined || mark.stamp.kind !== "local") {
    const there = shadow.seen.at.get(event.path);
    const says = there === undefined ? [] : [asNamed(store, there)];
    const saysNote = mark === undefined ? "device-made" : mark.stamp.kind;
    report(state, mark, {
      site: "save",
      event: eventOf(event),
      today,
      says,
      locals: there === undefined ? [] : [there],
      at: there === undefined ? null : event.path,
      todayNote,
      saysNote,
      same: plan === null || (there !== undefined && sameFiles(today, says)) || there === undefined,
    });
    return;
  }
  const local = merged(shadow.seen, mark.stamp.local);
  const at = shadow.seen.where.get(local);
  const says = at === undefined ? [] : [asNamed(store, local)];
  const path = at === event.path ? "here" : at === undefined ? "dropped" : "elsewhere";
  report(state, mark, {
    site: "save",
    event: eventOf(event),
    today,
    says,
    locals: [local],
    at: at ?? null,
    todayNote,
    saysNote: path,
    same: plan === null || (path === "here" && sameFiles(today, says)),
  });
}

/** The read of a save returned: rule 21 reads again when an event since names the path. */
export function saveRead(
  state: DeviceState,
  path: VaultPath,
  mark: EventMark | undefined,
  issued: number | undefined,
  found: boolean,
  again: boolean,
): void {
  const { shadow, settings } = state;
  if (shadow === undefined || issued === undefined || !found) return;
  if (settings.identity === undefined) return;
  const { paths } = state.settings;
  const names = (p: VaultPath): boolean => p === path || paths.isAncestor(p, path);
  const since = state.events.filter(
    (e) => (e.mark?.n ?? 0) > issued && (names(e.path) || (e.kind === "rename" && names(e.toPath))),
  );
  const stale = since.length > 0;
  report(state, mark, {
    site: "save-read",
    event: { kind: "modify", path },
    today: [],
    says: [],
    todayNote: again ? "read-again" : "recorded",
    saysNote: stale ? `read-again after ${since.map((e) => e.kind).join(" ")}` : "recorded",
    same: stale === again,
  });
}

/** What the stamp of a user's delete event says it deleted (rules 4, 22 and 23). */
export type DeleteSays =
  /**
   * The map does not say: the event has no stamp, or came before this run's first listing; the
   * stamp's file, or the one standing at the path, is known only by what may be an echo; the disk does
   * not agree with the map; or the rows call the file missing or absent, which is theirs to
   * decide. It is decided as before the map. `real` and `not` are the map after either answer.
   */
  | { readonly kind: "rows"; readonly real: Seen | null; readonly not: Seen | null }
  /** The echo of a removal of the device's own. */
  | { readonly kind: "own" }
  /** Nothing is known of what the event deleted. */
  | { readonly kind: "unknown" }
  /** The file stands in the vault, so the event deletes nothing. */
  | { readonly kind: "stands"; readonly seen: Seen }
  /** The file is gone. `file` is what it is to the rows now. */
  | { readonly kind: "gone"; readonly seen: Seen; readonly file: Named };

/**
 * The delete event stamped `mark` is processed: the check found the bytes `hash` at `path`, or none.
 * `ownMove` says that a rename may be the echo of a move the device still remembers as its own.
 */
export function deleteSays(
  state: DeviceState,
  path: VaultPath,
  mark: EventMark | undefined,
  hash: ContentHash | null,
  ownMove: (from: VaultPath, to: VaultPath) => boolean,
): DeleteSays {
  const { shadow, store } = state;
  if (shadow === undefined || store === null || mark === undefined) {
    return { kind: "rows", real: null, not: null };
  }
  const { stamp } = mark;
  if (stamp.kind === "own") return { kind: "own" };
  if (stamp.kind !== "local") {
    return mark.gap === true ? { kind: "rows", real: null, not: null } : { kind: "unknown" };
  }
  const { seen } = shadow;
  const { paths } = state.settings;
  const local = merged(seen, stamp.local);
  if (stamp.provided !== undefined && mark.gap !== true) {
    if (hash === null || seen.at.get(path) !== stamp.provided.step) return { kind: "unknown" };
    return goneSays(store, seen, local);
  }
  // What a reconcile or a scan recorded of the save, while the event waited, is another file (seed 5813).
  const own = (standing: LocalId): boolean => linkOf(store, standing).kind !== "unlinked";
  const [after, real] = decideDelete(seen, paths, mark.n, stamp.local, path, hash !== null, own);
  if (mark.gap === true || stamp.suspect === true) return { kind: "rows", real: after, not: after };
  if (hash !== null && !seen.where.has(local)) {
    const brought = broughtBy(seen, path);
    const echo = brought !== null && ownMove(brought.from, brought.to);
    if (echo || !knowsStanding(seen, paths, path, hash)) {
      return { kind: "rows", real: processed(seen, mark.n, path), not: after };
    }
  }
  return real ? goneSays(store, after, local) : { kind: "stands", seen: after };
}

function goneSays(store: DeviceStoreSnapshot, seen: Seen, local: LocalId): DeleteSays {
  const file = asNamed(store, local);
  const absent =
    file.kind === "file"
      ? hasMissingItem(store.missing, file.file)
      : file.kind === "queued" && queuedItem(store.queue, file.operationId)?.foundAbsent === true;
  return absent ? { kind: "rows", real: seen, not: seen } : { kind: "gone", seen, file };
}

/** The map after a delete event was decided: `real` says the rows' rule took it for a delete. */
export function afterDelete(state: DeviceState, says: DeleteSays, real: boolean): DeviceState {
  const { shadow } = state;
  let seen: Seen | null = null;
  if (says.kind === "rows") seen = real ? says.real : says.not;
  else if (says.kind === "stands" || says.kind === "gone") seen = says.seen;
  if (shadow === undefined || seen === null) return state;
  return { ...state, shadow: { ...shadow, seen } };
}

/** The local file of `binding` is nowhere in the map. */
export function standsNowhere(state: DeviceState, local: LocalId | null | undefined): boolean {
  if (state.shadow === undefined) return false;
  return local === null || local === undefined || !state.shadow.seen.where.has(local);
}

/** The files in `rows` whose delete an event stamped `mark` can be: null when the map does not say. */
export function stampedLocal(state: DeviceState, mark: EventMark | undefined): LocalId | null {
  if (state.shadow === undefined || mark === undefined || mark.gap === true) return null;
  const { stamp } = mark;
  if (stamp.kind !== "local" || stamp.suspect === true || stamp.provided !== undefined) return null;
  return merged(state.shadow.seen, stamp.local);
}

/** The local file a rename stamped `mark` took from `from`: null when the map does not say. */
export function stampedFrom(
  state: DeviceState,
  mark: EventMark | undefined,
  from: VaultPath,
): LocalId | null {
  if (state.shadow === undefined || mark === undefined || mark.gap === true) return null;
  if (mark.stamp.kind !== "folder") return stampedLocal(state, mark);
  const member = mark.stamp.members.find((m) => m.from === from);
  return member === undefined ? null : merged(state.shadow.seen, member.local);
}

/** A file the stamp of a rename says it moved, as the rows know that file. */
export interface StampedMove {
  readonly named: Exclude<Named, { readonly kind: "new" }>;
  readonly from: VaultPath;
  readonly to: VaultPath;
}

/**
 * The files of the rows that a rename from `from` to `to` stamped `mark` moved, each from where the
 * events before it had put the file: none when the map does not say.
 */
export function stampedMoves(
  state: DeviceState,
  mark: EventMark | undefined,
  from: VaultPath,
  to: VaultPath,
): readonly StampedMove[] {
  const { shadow, store } = state;
  if (shadow === undefined || store === null || mark === undefined || mark.gap === true) return [];
  const { stamp } = mark;
  if (stamp.kind === "local" && stamp.unknownSource === true) return [];
  const alone = stampedLocal(state, mark);
  const members =
    stamp.kind === "folder" ? stamp.members : alone === null ? [] : [{ local: alone, from, to }];
  const out: StampedMove[] = [];
  for (const member of members) {
    const named = asNamed(store, merged(shadow.seen, member.local));
    if (named.kind !== "new") out.push({ named, from: member.from, to: member.to });
  }
  return out;
}

/** A delete event was decided as `says`: `after` is the state it left. */
export function deleteDecided(
  before: DeviceState,
  after: DeviceState,
  path: VaultPath,
  mark: EventMark | undefined,
  hash: ContentHash | null,
  says: DeleteSays,
): void {
  const { store } = before;
  if (store === null || before.settings.identity === undefined) return;
  const tx = plannedCommit(before, after);
  const today = (tx?.putQueue ?? []).filter((q) => q.kind === "delete").map(refOf);
  const file = says.kind === "gone" ? says.file : null;
  report(before, mark, {
    site: "delete",
    event: { kind: "delete", path },
    today,
    says: file === null || file.kind === "new" ? [] : [file],
    todayNote: hash === null ? notesOf(tx) : `present ${notesOf(tx)}`,
    saysNote: says.kind,
    present: hash !== null,
    same: true,
  });
}

function recordedPath(store: DeviceStoreSnapshot, named: Named): VaultPath | null {
  if (named.kind === "file") {
    return bindingOfFile(store.bindings, named.file)?.path ?? null;
  }
  if (named.kind === "new") return null;
  const create = queuedItem(store.queue, named.operationId);
  return create === undefined ? null : localPathOfCreate(store.queue, create);
}

/** A rename event is recorded: `after` is the state today's code left. `disk` is a listing, if any. */
export function renameDecided(
  before: DeviceState,
  after: DeviceState,
  event: { readonly path: VaultPath; readonly toPath: VaultPath },
  mark: EventMark | undefined,
  disk: ReadonlySet<VaultPath> | null,
): void {
  const { shadow, store } = before;
  if (shadow === undefined || store === null || before.settings.identity === undefined) return;
  if (after.job?.kind === "record" && after.job.stage !== "read") return;
  const tx = plannedCommit(before, after);
  const today: Named[] = [];
  for (const q of tx?.putQueue ?? []) {
    if (q.target.kind === "members") today.push(...q.target.members.map((m) => m.target));
    else if (q.kind === "delete") today.push(refOf(q));
  }
  const says: Named[] = [];
  const locals: LocalId[] = [];
  let saysNote: string = mark?.stamp.kind ?? "unmarked";
  const add = (local: LocalId, to: VaultPath): void => {
    const file = merged(shadow.seen, local);
    locals.push(file);
    const named = asNamed(store, file);
    if (named.kind === "new" || recordedPath(store, named) === to) return;
    const key = named.kind === "file" ? fileKey(named.file) : createKey(named.operationId);
    if (lastItemOn(store.queue, key)?.kind === "delete") saysNote += " deleted";
    else says.push(named);
  };
  const stamp = mark?.stamp;
  if (stamp?.kind === "local") {
    add(stamp.local, event.toPath);
    if (stamp.provided !== undefined) saysNote += " left-unseen";
    if (stamp.unknownSource === true) saysNote += " unknown-source";
  } else if (stamp?.kind === "echo-or") {
    add(stamp.local, event.toPath);
  } else if (stamp?.kind === "folder") {
    for (const m of stamp.members) {
      const there = shadow.seen.where.get(merged(shadow.seen, m.local)) === m.to;
      if (disk !== null && there && !disk.has(m.to)) saysNote = "folder member-absent";
      else add(m.local, m.to);
    }
  }
  report(before, mark, {
    site: "rename",
    event: { kind: "rename", path: event.path, toPath: event.toPath },
    today,
    says,
    locals,
    todayNote: notesOf(tx),
    saysNote,
    same: sameFiles(today, says) || byPolicy(tx, today, says),
  });
}

/** The source of a rename that may be an echo was looked at; today's code took it for one or not. */
export function echoDecided(
  state: DeviceState,
  mark: EventMark | undefined,
  event: { readonly path: VaultPath; readonly toPath: VaultPath },
  sourceEmpty: boolean,
  echo: boolean,
): DeviceState {
  const { shadow } = state;
  if (shadow === undefined || mark === undefined) return state;
  const { paths } = state.settings;
  const asked = mark.stamp.kind === "echo-or";
  const user = asked && isUsers(shadow.seen, paths, mark.n, sourceEmpty);
  report(state, mark, {
    site: "echo",
    event: { kind: "rename", path: event.path, toPath: event.toPath },
    today: [],
    says: [],
    todayNote: echo ? "echo" : "rename",
    saysNote: asked ? (user ? "rename" : "echo") : mark.stamp.kind,
    present: !sourceEmpty,
    same: asked ? user !== echo : echo === (mark.stamp.kind === "own"),
  });
  // The map follows what was recorded, so the events behind the rename name the files the rows do.
  return asked ? echoResolved(state, mark, !echo) : state;
}

function echoResolved(state: DeviceState, mark: EventMark, user: boolean): DeviceState {
  const { shadow } = state;
  if (shadow === undefined) return state;
  const [seen, resolved] = decideEcho(shadow.seen, state.settings.paths, mark.n, user);
  return withResolved({ ...state, shadow: { ...shadow, seen } }, resolved);
}

/** A rename stamped as a possible echo is recorded as the user's with no look at its source. */
export function echoNotAsked(state: DeviceState, mark: EventMark | undefined): DeviceState {
  if (mark === undefined || mark.stamp.kind !== "echo-or") return state;
  return echoResolved(state, mark, true);
}

/** A step found its file gone and took a waiting delete at its path for the file's (FR-144). */
export function deleteTaken(
  state: DeviceState,
  path: VaultPath,
  mark: EventMark | undefined,
  file: FileId | undefined,
): DeviceState {
  const { shadow, store } = state;
  if (shadow === undefined || store === null || file === undefined) return state;
  if (state.settings.identity === undefined) return state;
  const stamp = mark?.stamp;
  const local = stamp?.kind === "local" ? merged(shadow.seen, stamp.local) : null;
  const named = local === null ? null : asNamed(store, local);
  report(state, mark, {
    site: "step-found-gone",
    event: { kind: "delete", path },
    today: [{ kind: "file", file }],
    says: named === null || named.kind === "new" ? [] : [named],
    locals: local === null ? [] : [local],
    todayNote: "delete",
    saysNote: stamp?.kind ?? "unmarked",
  });
  return state;
}

/** A file today's code finds at a path, and what the map says stands there. Returns the file. */
export function asked<T>(
  state: DeviceState,
  site: string,
  path: VaultPath,
  found: T,
  today: Named | null,
): T {
  const { shadow, store } = state;
  const observer = state.settings.identity;
  if (shadow === undefined || store === null || observer === undefined) return found;
  const { paths } = state.settings;
  const at = shadow.seen.at.get(path);
  const named = at === undefined ? null : asNamed(store, at);
  const touches = (p: VaultPath): boolean => p === path || paths.isAncestor(p, path);
  const waiting =
    state.kept.includes(path) ||
    tainted(shadow.seen, paths, path) ||
    state.events.some((e) => touches(e.path) || (e.kind === "rename" && touches(e.toPath)));
  observer.asked({ site, path, today, seen: named, local: at ?? null, rows: store, waiting });
  return found;
}

/**
 * A rename that may be an echo is no longer waiting, and nothing decided it: today's code dropped
 * the event. What waited behind it is counted, the rename as the user's.
 */
export function shadowTidy(state: DeviceState): DeviceState {
  const { shadow } = state;
  if (shadow === undefined || shadow.seen.open.length === 0) return state;
  let next = state;
  for (const { of } of shadow.seen.open) {
    if (of.kind !== "echo") continue;
    const waits =
      next.events.some((e) => e.mark?.n === of.n) ||
      (next.job?.kind === "record" && next.job.mark?.n === of.n);
    if (!waits && next.shadow !== undefined) {
      const [seen, resolved] = decideEcho(next.shadow.seen, next.settings.paths, of.n, true);
      next = withResolved({ ...next, shadow: { ...next.shadow, seen } }, resolved);
    }
  }
  return next;
}
