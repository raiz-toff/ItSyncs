/**
 * The seen map: which local file stands at which path of the vault, once every vault event received
 * so far and every step of the device's own is counted (data-model 3.11).
 *
 * A local file is named by a `LocalId`, a number of the device's own. An event is stamped, as it
 * arrives, with the local file it is about; nothing decides that again later. The module is pure: it
 * knows no binding, no queue and no bytes, and reads nothing. What a local file is to the server is
 * the rows' business (`locals.ts`).
 *
 * `Seen` is never changed in place.
 */
import type { ContentHash, LocalId, PathPolicy, VaultPath } from "@obsidockd/protocol";
import { withEntry, without } from "./ordered-map.js";
import { EMPTY_SHELF, type Shelf, shelve, shelved, unshelve } from "./shelf.js";

/** A vault event as the map counts it. */
export type SeenEvent =
  | { readonly kind: "create" | "modify" | "delete"; readonly path: VaultPath }
  | { readonly kind: "rename"; readonly path: VaultPath; readonly toPath: VaultPath };

/** The number of an event. One sequence for the run of the machine, from 1. */
export type EventNumber = number;

/** A local file a folder rename moved, and the one it moved onto, if any. */
export interface StampMember {
  readonly local: LocalId;
  readonly from: VaultPath;
  readonly to: VaultPath;
  readonly displaces?: LocalId;
}

/** What an event is about, fixed as it arrives. */
export type Stamp =
  | {
      readonly kind: "local";
      readonly local: LocalId;
      /** The file that stood where a rename put this one. */
      readonly displaces?: LocalId;
      /** A file saved where the delete of this one still waits: perhaps the same file saved again. */
      readonly resumes?: LocalId;
      /** A rename whose source the map knew nothing at. */
      readonly unknownSource?: true;
      /**
       * The file had left `path` unseen before a step of the device's own put `step` there. The
       * stamp stands only while `step` is still there when the event is processed.
       */
      readonly provided?: { readonly path: VaultPath; readonly step: LocalId };
      /** A delete of a file known only by an event that may be a late echo (`Seen.suspect`). */
      readonly suspect?: true;
    }
  | { readonly kind: "folder"; readonly members: readonly StampMember[] }
  /** The echo of a removal or a move of the device's own. */
  | { readonly kind: "own" }
  /**
   * Received while a step at its path was in flight, until the step's result is in, or behind a
   * rename at its path that may be an echo, until that is decided.
   */
  | { readonly kind: "pending"; readonly before: LocalId | null; readonly after: LocalId | null }
  /** A rename that may be the late echo of a move of the device's own, or the user's move of `local`. */
  | { readonly kind: "echo-or"; readonly local: LocalId }
  /** The map held nothing the event could be about, or the event repeats one already counted. */
  | { readonly kind: "none" };

/** One step of the device's own, as it changes the vault. */
export interface OwnStep {
  /** The file the step is about. */
  readonly local: LocalId;
  /** The path the step takes a file away from, and how the platform reports that. */
  readonly vacates: {
    readonly path: VaultPath;
    readonly echo: "rename" | "delete" | "perhaps-delete";
  } | null;
  /** The path the step puts the file at. `empty` says it was checked to be empty. */
  readonly puts: {
    readonly path: VaultPath;
    readonly empty: boolean;
    readonly hash: ContentHash | null;
  } | null;
}

interface Numbered {
  readonly n: EventNumber;
  readonly event: SeenEvent;
}

/** What is not known yet, and the events that wait for it. */
interface Open {
  /** A step whose result is not in, or a rename that may be the echo of an own move. */
  readonly of:
    | { readonly kind: "step"; readonly step: OwnStep }
    | { readonly kind: "echo"; readonly n: EventNumber; readonly event: SeenEvent };
  /** Paths whose files are not known until it is. */
  readonly tainted: readonly VaultPath[];
  readonly events: readonly Numbered[];
}

export interface Seen {
  /** The number of the last event. */
  readonly n: EventNumber;
  /** The next `LocalId` to mint. */
  readonly next: number;
  readonly at: ReadonlyMap<VaultPath, LocalId>;
  readonly where: ReadonlyMap<LocalId, VaultPath>;
  /** Files that had left a path unseen before a step of the device's own filled it (rule 17). */
  readonly limbo: ReadonlyMap<VaultPath, LocalId>;
  /** The waiting deletes a save at their path may resume (rule 8). */
  readonly left: ReadonlyMap<VaultPath, { readonly local: LocalId; readonly n: EventNumber }>;
  /** The file each file was saved over, while its delete waited (rule 8). */
  readonly again: ReadonlyMap<LocalId, LocalId>;
  /** The rename that last put each file where it is (rule 12a). */
  readonly came: Shelf<LocalId, { readonly from: VaultPath; readonly to: VaultPath }>;
  /** Removals of the device's own whose delete event is still to come. */
  readonly removals: readonly { readonly path: VaultPath; readonly sure: boolean }[];
  /**
   * Paths whose file came there after a removal of the device's own, and where the delete event that
   * was then taken for the removal's may be the user's of that file. A file that arrives there next
   * shows it was.
   */
  readonly doubted: ReadonlyMap<VaultPath, LocalId>;
  /** Moves of the device's own whose rename event may still come. */
  readonly moves: readonly { readonly from: VaultPath; readonly to: VaultPath }[];
  /** Paths the device wrote a file at, whose create or modify event may still come. */
  readonly writes: readonly VaultPath[];
  /** Files known only by an event that may be such a late echo. */
  readonly suspect: ReadonlySet<LocalId>;
  /** The bytes the device itself put in a file, while no later event is about the file. */
  readonly wrote: Shelf<LocalId, ContentHash>;
  /** Files found to be another one saved again (rule 23). */
  readonly merged: ReadonlyMap<LocalId, LocalId>;
  readonly open: readonly Open[];
  /** The events received since a listing was asked for, or null with none asked for. */
  readonly sinceListing: readonly SeenEvent[] | null;
}

export const NOTHING_SEEN: Seen = {
  n: 0,
  next: 1,
  at: new Map(),
  where: new Map(),
  limbo: new Map(),
  left: new Map(),
  again: new Map(),
  came: EMPTY_SHELF,
  removals: [],
  doubted: new Map(),
  moves: [],
  writes: [],
  suspect: new Set(),
  wrote: EMPTY_SHELF,
  merged: new Map(),
  open: [],
  sinceListing: null,
};

/** Own removals and moves kept for matching, as in `queue/record.ts`. */
const KEPT = 256;

export type SeenPaths = Pick<PathPolicy, "isAncestor">;

/** What the device knows beyond the map when an event arrives. */
export interface Arrival {
  /** The one file that may be back at `path` after a gap in the events (rule 7a), or null. */
  readonly returning?: (path: VaultPath) => LocalId | null;
}

/** The file after the merges that named it another one. */
export function merged(seen: Seen, local: LocalId): LocalId {
  let current = local;
  for (;;) {
    const next = seen.merged.get(current);
    if (next === undefined) return current;
    current = next;
  }
}

export function mint(seen: Seen): readonly [Seen, LocalId] {
  return [{ ...seen, next: seen.next + 1 }, seen.next as LocalId];
}

/** `local` is nowhere in the map. */
export function lift(seen: Seen, local: LocalId): Seen {
  const path = seen.where.get(local);
  if (path === undefined) return seen;
  return { ...seen, at: without(seen.at, path), where: without(seen.where, local) };
}

/** `local` stands at `path`. What stood there is nowhere. */
export function place(seen: Seen, local: LocalId, path: VaultPath): Seen {
  const other = seen.at.get(path);
  if (other === local) return seen;
  const from = seen.where.get(local);
  const left = from === undefined ? seen.at : without(seen.at, from);
  const others = other === undefined ? seen.where : without(seen.where, other);
  return {
    ...seen,
    at: withEntry(without(left, path), path, local),
    where: withEntry(without(others, local), local, path),
  };
}

function under(seen: Seen, paths: SeenPaths, folder: VaultPath): [VaultPath, LocalId][] {
  return [...seen.at].filter(([path]) => paths.isAncestor(folder, path));
}

function movedTo(path: VaultPath, from: VaultPath, to: VaultPath): VaultPath {
  return `${to}${path.slice(from.length)}` as VaultPath;
}

/** An event about `local` ends what the device knew of its bytes. */
function touched(seen: Seen, local: LocalId): Seen {
  let { suspect } = seen;
  if (suspect.has(local)) suspect = new Set([...suspect].filter((l) => l !== local));
  const { wrote } = seen;
  if (suspect === seen.suspect && shelved(wrote, local) === undefined) return seen;
  return { ...seen, suspect, wrote: unshelve(wrote, local) };
}

/** A file arrives at `path`: a removal that may have no event, and a file in limbo there, end. */
function arrives(before: Seen, path: VaultPath, onto: boolean): Seen {
  let seen = before;
  const doubt = seen.doubted.get(path);
  // A create there may be the late echo of the device's own write of that file.
  if (doubt !== undefined && !seen.writes.includes(path)) {
    seen = { ...seen, doubted: without(seen.doubted, path) };
    if (onto && seen.at.get(path) === doubt) {
      // The path was empty: the file had left it, and the removal's own event is still to come.
      const removal = { path, sure: true };
      seen = { ...lift(seen, doubt), removals: [...seen.removals, removal].slice(-KEPT) };
    }
  }
  const removals = seen.removals.filter((r) => r.sure || r.path !== path);
  const same = removals.length === seen.removals.length;
  return {
    ...seen,
    limbo: without(seen.limbo, path),
    removals: same ? seen.removals : removals,
  };
}

function oneLess(writes: readonly VaultPath[], path: VaultPath): readonly VaultPath[] {
  const at = writes.indexOf(path);
  return at < 0 ? writes : writes.filter((_, index) => index !== at);
}

function onSave(seen: Seen, event: SeenEvent, arrival: Arrival): readonly [Seen, Stamp] {
  const { path } = event;
  const shown = arrives(seen, path, event.kind === "create");
  const known = shown.at.get(path);
  if (known !== undefined) {
    // The same echo again says no more than the first.
    const again = shown.suspect.has(known);
    const taken = { ...shown, writes: oneLess(shown.writes, path) };
    return [again ? taken : touched(taken, known), { kind: "local", local: known }];
  }
  const back = event.kind === "modify" ? (arrival.returning?.(path) ?? null) : null;
  if (back !== null) return [place(shown, back, path), { kind: "local", local: back }];
  const echo = shown.writes.includes(path);
  const [minted, local] = mint({ ...shown, writes: oneLess(shown.writes, path) });
  if (echo) {
    // Perhaps the late echo of the device's own write, whose file has left the path since.
    const suspect = new Set(minted.suspect).add(local);
    return [
      { ...place(minted, local, path), suspect },
      { kind: "local", local },
    ];
  }
  const resumes = minted.left.get(path)?.local;
  const placed = place(minted, local, path);
  if (resumes === undefined) return [placed, { kind: "local", local }];
  const again = withEntry(placed.again, local, resumes);
  return [
    { ...placed, again },
    { kind: "local", local, resumes },
  ];
}

function onDelete(seen: Seen, path: VaultPath, n: EventNumber): readonly [Seen, Stamp] {
  const own = seen.removals.findIndex((r) => r.path === path);
  if (own >= 0) {
    const removals = seen.removals.filter((_, i) => i !== own);
    const there = seen.at.get(path);
    const doubted = there === undefined ? seen.doubted : withEntry(seen.doubted, path, there);
    return [{ ...seen, removals, doubted }, { kind: "own" }];
  }
  const late = seen.limbo.get(path);
  const standing = seen.at.get(path);
  if (late !== undefined && standing !== undefined) {
    const provided = { path, step: standing };
    return [
      { ...seen, limbo: without(seen.limbo, path) },
      { kind: "local", local: late, provided },
    ];
  }
  if (standing === undefined) return [seen, { kind: "none" }];
  const gone = touched(lift({ ...seen, doubted: without(seen.doubted, path) }, standing), standing);
  return [
    {
      ...gone,
      came: unshelve(gone.came, standing),
      left: withEntry(gone.left, path, { local: standing, n }),
    },
    seen.suspect.has(standing)
      ? { kind: "local", local: standing, suspect: true }
      : { kind: "local", local: standing },
  ];
}

/** A rename ends what a save at a path it changes could resume, the one from the path too (BH). */
function leftAfter(seen: Seen, paths: SeenPaths, from: VaultPath, to: VaultPath): Seen {
  let { left } = seen;
  for (const path of seen.left.keys()) {
    const changed = path === from || path === to;
    if (changed || paths.isAncestor(from, path) || paths.isAncestor(to, path)) {
      left = without(left, path);
    }
  }
  return left === seen.left ? seen : { ...seen, left };
}

function moveOne(
  seen: Seen,
  local: LocalId,
  from: VaultPath,
  to: VaultPath,
): readonly [Seen, LocalId | undefined] {
  const shown = arrives(seen, to, true);
  const onto = shown.at.get(to);
  const displaced = onto === local ? undefined : onto;
  const placed = place(shown, local, to);
  return [touched({ ...placed, came: shelve(placed.came, local, { from, to }) }, local), displaced];
}

/** Whether the map already counted the move of every file this rename could be about. */
function repeats(seen: Seen, paths: SeenPaths, from: VaultPath, to: VaultPath): boolean {
  const cameFrom = (path: VaultPath, local: LocalId): boolean => {
    const came = shelved(seen.came, local);
    return came !== undefined && came.to === path && came.from === movedTo(path, to, from);
  };
  const standing = seen.at.get(to);
  if (standing !== undefined) return cameFrom(to, standing);
  return under(seen, paths, to).some(([path, local]) => cameFrom(path, local));
}

function onRename(
  seen: Seen,
  paths: SeenPaths,
  from: VaultPath,
  to: VaultPath,
): readonly [Seen, Stamp] {
  const standing = seen.at.get(from);
  const own = seen.moves.some((m) => m.from === from && m.to === to);
  if (own) {
    // A user's rename leaves its source empty. With the source filled again only a look at it tells
    // the late echo from the user's own rename; with nothing there the echo moves nothing.
    return [seen, standing === undefined ? { kind: "own" } : { kind: "echo-or", local: standing }];
  }
  const late = seen.limbo.get(from);
  if (late !== undefined && standing !== undefined) {
    const free = leftAfter({ ...seen, limbo: without(seen.limbo, from) }, paths, from, to);
    const [moved, displaces] = moveOne(free, late, from, to);
    const provided = { path: from, step: standing };
    return [
      moved,
      displaces === undefined
        ? { kind: "local", local: late, provided }
        : { kind: "local", local: late, provided, displaces },
    ];
  }
  if (standing !== undefined) {
    const [moved, displaces] = moveOne(leftAfter(seen, paths, from, to), standing, from, to);
    return [
      moved,
      displaces === undefined
        ? { kind: "local", local: standing }
        : { kind: "local", local: standing, displaces },
    ];
  }
  const inside = under(seen, paths, from);
  if (inside.length > 0) {
    const members: StampMember[] = [];
    let moving = leftAfter(seen, paths, from, to);
    for (const [path, local] of inside) {
      const target = movedTo(path, from, to);
      if (seen.suspect.has(local) && moving.at.has(target)) {
        moving = lift(moving, local);
        continue;
      }
      const [moved, displaces] = moveOne(moving, local, path, target);
      moving = { ...moved, limbo: without(moved.limbo, path) };
      members.push({
        local,
        from: path,
        to: target,
        ...(displaces === undefined ? {} : { displaces }),
      });
    }
    return [moving, { kind: "folder", members }];
  }
  if (repeats(seen, paths, from, to)) return [seen, { kind: "none" }];
  // A path the map holds files under is a folder: no file can have come to it.
  if (under(seen, paths, to).length > 0) return [seen, { kind: "none" }];
  const shown = arrives(seen, to, true);
  const displaces = shown.at.get(to);
  const [minted, local] = mint(leftAfter(shown, paths, from, to));
  return [
    place(minted, local, to),
    displaces === undefined
      ? { kind: "local", local, unknownSource: true }
      : { kind: "local", local, unknownSource: true, displaces },
  ];
}

function count(
  seen: Seen,
  paths: SeenPaths,
  event: SeenEvent,
  n: EventNumber,
  arrival: Arrival,
): readonly [Seen, Stamp] {
  switch (event.kind) {
    case "create":
    case "modify":
      return onSave(seen, event, arrival);
    case "delete":
      return onDelete(seen, event.path, n);
    case "rename":
      return onRename(seen, paths, event.path, event.toPath);
    default:
      return event satisfies never;
  }
}

function related(paths: SeenPaths, a: VaultPath, b: VaultPath): boolean {
  return a === b || paths.isAncestor(a, b) || paths.isAncestor(b, a);
}

/** An event reaches the core: it gets its number and its stamp, and the map counts it. */
export function receive(
  seen: Seen,
  paths: SeenPaths,
  event: SeenEvent,
  arrival: Arrival = {},
): readonly [Seen, EventNumber, Stamp] {
  const n = seen.n + 1;
  const { sinceListing } = seen;
  const numbered: Seen = {
    ...seen,
    n,
    sinceListing: sinceListing === null ? null : [...sinceListing, event],
  };
  const [next, stamp] = route(numbered, paths, { n, event }, arrival);
  return [next, n, stamp];
}

function namesOf(event: SeenEvent): VaultPath[] {
  return event.kind === "rename" ? [event.path, event.toPath] : [event.path];
}

function inOrder(events: readonly Numbered[]): readonly Numbered[] {
  return [...events].sort((a, b) => a.n - b.n);
}

/** An event waits for what is open at its paths, or is counted. */
function route(
  seen: Seen,
  paths: SeenPaths,
  { n, event }: Numbered,
  arrival: Arrival,
): readonly [Seen, Stamp] {
  const names = namesOf(event);
  // The newest of them: what waits behind it is counted before what waits behind an older one.
  const at = seen.open.findLastIndex((o) =>
    names.some((p) => o.tainted.some((t) => related(paths, p, t))),
  );
  if (at >= 0) {
    const open = seen.open.map((o, index) =>
      index === at
        ? { ...o, tainted: [...o.tainted, ...names], events: inOrder([...o.events, { n, event }]) }
        : o,
    );
    const of = seen.open[at]?.of;
    const before = seen.at.get(event.path) ?? null;
    const step = of?.kind === "step" ? of.step : null;
    const after = step?.puts?.path === event.path ? step.local : null;
    return [
      { ...seen, open },
      { kind: "pending", before, after },
    ];
  }
  const [next, stamp] = count(seen, paths, event, n, arrival);
  if (stamp.kind !== "echo-or") return [next, stamp];
  const open: Open = { of: { kind: "echo", n, event }, tainted: names, events: [] };
  return [{ ...next, open: [...next.open, open] }, stamp];
}

/** The stamp an event that had waited got. */
export interface Resolved {
  readonly n: EventNumber;
  readonly stamp: Stamp;
}

function replay(seen: Seen, paths: SeenPaths, events: readonly Numbered[], out: Resolved[]): Seen {
  let next = seen;
  for (const one of events) {
    const [counted, stamp] = route(next, paths, one, {});
    next = counted;
    if (stamp.kind !== "pending") out.push({ n: one.n, stamp });
  }
  return next;
}

/** Whether events at the path are still undecided, so the map does not say what stands there. */
export function tainted(seen: Seen, paths: SeenPaths, path: VaultPath): boolean {
  return seen.open.some((o) => o.tainted.some((t) => related(paths, t, path)));
}

/** A step of the device's own is handed to the vault. */
export function begin(seen: Seen, step: OwnStep): Seen {
  const tainted: VaultPath[] = [];
  if (step.vacates !== null) tainted.push(step.vacates.path);
  if (step.puts !== null) tainted.push(step.puts.path);
  return { ...seen, open: [...seen.open, { of: { kind: "step", step }, tainted, events: [] }] };
}

/**
 * How many of the events received in flight are from before the step put its file at `at`, a path it
 * found empty (rule 14; the reasoning of `waitingBeforeArrival`). A file those events show at the
 * path was not there when the step found it empty, so the event that takes it away is from before;
 * the first one nothing of that kind explains, and every later one, may be about the step's file.
 */
function beforeArrival(
  seen: Seen,
  paths: SeenPaths,
  events: readonly Numbered[],
  at: VaultPath,
): number {
  let known = 0;
  let stands = seen.at.has(at) && !suspected(seen, at);
  for (const [index, { event }] of events.entries()) {
    const leaves =
      event.kind === "rename"
        ? event.path === at || paths.isAncestor(event.path, at)
        : event.kind === "delete" && event.path === at;
    if (leaves) {
      if (!stands) return known;
      known = index + 1;
      stands = false;
      continue;
    }
    if (event.kind === "rename") {
      if (paths.isAncestor(event.toPath, at)) return known;
      // A file renamed onto the path, like a new one saved there, shows that it was empty.
      if (event.toPath === at) stands = true;
      continue;
    }
    if (event.path !== at || event.kind === "delete") continue;
    if (event.kind !== "create" && !stands) return known;
    stands = true;
  }
  return known;
}

/**
 * How many of the events received in flight are from before the step took its file away from `at`.
 * The file stood there when the step ran, so a rename that took it away came before, with those up to
 * the one that brought it back. Anything else there, as the echo of the step's own removal, came after.
 */
function beforeLeaving(paths: SeenPaths, events: readonly Numbered[], at: VaultPath): number {
  let known = 0;
  let now = at;
  for (const [index, { event }] of events.entries()) {
    if (event.kind !== "rename") {
      if (event.kind === "delete" && event.path === now) return known;
      continue;
    }
    if (event.path !== now && !paths.isAncestor(event.path, now)) continue;
    now = movedTo(now, event.path, event.toPath);
    if (now === at) known = index + 1;
  }
  return known;
}

function applied(seen: Seen, step: OwnStep, echoes: boolean): Seen {
  let next = seen;
  const { vacates, puts, local } = step;
  if (vacates !== null) {
    const there = next.at.get(vacates.path);
    if (there !== undefined) next = lift(next, there);
    if (vacates.echo === "rename" && puts !== null) {
      const move = { from: vacates.path, to: puts.path };
      next = { ...next, moves: [...next.moves, move].slice(-KEPT) };
    } else if (vacates.echo !== "rename" && echoes) {
      const removal = { path: vacates.path, sure: vacates.echo === "delete" };
      next = { ...next, removals: [...next.removals, removal].slice(-KEPT) };
    }
  }
  if (puts === null) return next;
  const other = next.at.get(puts.path);
  next = place(next, local, puts.path);
  if (other !== undefined && other !== local && puts.empty && !seen.suspect.has(other)) {
    next = { ...next, limbo: withEntry(next.limbo, puts.path, other) };
  }
  const came =
    vacates?.echo === "rename"
      ? shelve(next.came, local, { from: vacates.path, to: puts.path })
      : unshelve(next.came, local);
  const wrote =
    puts.hash === null ? unshelve(next.wrote, local) : shelve(next.wrote, local, puts.hash);
  const writes =
    vacates?.echo === "rename" ? next.writes : [...next.writes, puts.path].slice(-KEPT);
  return { ...next, came, wrote, writes, left: without(next.left, puts.path) };
}

/**
 * The step's result is in. A step that found its work done removed nothing (`echoes`). Every event received in flight gets its stamp, in order. Nothing else
 * about an event is ever decided again.
 */
export function end(
  seen: Seen,
  paths: SeenPaths,
  done: boolean,
  echoes = true,
): readonly [Seen, readonly Resolved[]] {
  const flight = seen.open.find((o) => o.of.kind === "step");
  if (flight === undefined || flight.of.kind !== "step") return [seen, []];
  const { step } = flight.of;
  let next: Seen = { ...seen, open: seen.open.filter((o) => o !== flight) };
  const out: Resolved[] = [];
  const { puts, vacates } = step;
  const known = done
    ? Math.max(
        puts?.empty === true ? beforeArrival(next, paths, flight.events, puts.path) : 0,
        vacates === null ? 0 : beforeLeaving(paths, flight.events, vacates.path),
      )
    : 0;
  next = replay(next, paths, flight.events.slice(0, known), out);
  if (done) next = applied(next, step, echoes);
  next = replay(next, paths, flight.events.slice(known), out);
  return [next, out];
}

function suspected(seen: Seen, path: VaultPath): boolean {
  const local = seen.at.get(path);
  return local !== undefined && seen.suspect.has(local);
}

/**
 * The source of an undecided rename is empty because of what the user did there after it: the first
 * event received since that speaks of the source took a file away (`emptiedSince`).
 */
function emptiedSince(seen: Seen, n: EventNumber, paths: SeenPaths, from: VaultPath): boolean {
  const holds = (p: VaultPath): boolean => p === from || paths.isAncestor(p, from);
  const since = inOrder(seen.open.flatMap((o) => o.events)).filter((one) => one.n > n);
  for (const { event } of since) {
    if (event.kind === "delete" && event.path === from) return true;
    if (event.kind !== "rename") continue;
    const { path, toPath } = event;
    if (seen.moves.some((m) => m.from === path && m.to === toPath)) continue;
    if (holds(event.path)) return true;
    // A folder renamed onto one above it may have brought nothing to it.
    if (event.toPath === from) return false;
  }
  return false;
}

/**
 * Whether the rename numbered `n`, stamped `echo-or`, is the user's, once its source has been looked
 * at: a user's rename leaves it empty.
 */
export function isUsers(
  seen: Seen,
  paths: SeenPaths,
  n: EventNumber,
  sourceEmpty: boolean,
): boolean {
  const open = seen.open.find((o) => o.of.kind === "echo" && o.of.n === n);
  if (open === undefined || open.of.kind !== "echo") return false;
  const { path: from } = open.of.event;
  return sourceEmpty && !suspected(seen, from) && !emptiedSince(seen, n, paths, from);
}

/**
 * The rename numbered `n`, stamped `echo-or`, is decided: the user's, which the map counts now, or
 * the echo of the device's own move. Every event that waited for it gets its stamp.
 */
export function decideEcho(
  seen: Seen,
  paths: SeenPaths,
  n: EventNumber,
  user: boolean,
): readonly [Seen, readonly Resolved[]] {
  const open = seen.open.find((o) => o.of.kind === "echo" && o.of.n === n);
  if (open === undefined || open.of.kind !== "echo" || open.of.event.kind !== "rename") {
    return [seen, []];
  }
  const { path: from, toPath: to } = open.of.event;
  let next: Seen = { ...seen, open: seen.open.filter((o) => o !== open) };
  if (user) {
    const own = next.moves;
    const moves = own.filter((m) => m.from !== from || m.to !== to);
    next = { ...onRename({ ...next, moves }, paths, from, to)[0], moves: own };
  }
  const out: Resolved[] = [];
  next = replay(next, paths, open.events, out);
  return [next, out];
}

/** The event `n` at `path` is processed: a save can no longer resume what it deleted. */
export function processed(seen: Seen, n: EventNumber, path: VaultPath): Seen {
  return seen.left.get(path)?.n === n ? { ...seen, left: without(seen.left, path) } : seen;
}

/** `again` is `local`, saved again where its delete waited (rule 23). */
function merge(seen: Seen, again: LocalId, local: LocalId): Seen {
  const path = seen.where.get(again);
  const named = { ...seen, merged: withEntry(seen.merged, again, local) };
  return path === undefined ? named : place(named, local, path);
}

/**
 * The delete numbered `n` at `path`, stamped with `local`, is processed (rules 22 and 23). It is real
 * when the file stands nowhere and the disk agrees: no file is at the path, or the one there is
 * another. A file there that the map has only as that one saved again, or does not know, is the same
 * file (FR-130). One the rows have as a file of its own (`own`) is another, saved again or not.
 */
export function decideDelete(
  seen: Seen,
  paths: SeenPaths,
  n: EventNumber,
  local: LocalId,
  path: VaultPath,
  onDisk: boolean,
  own: (standing: LocalId) => boolean = () => false,
): readonly [Seen, boolean] {
  const resumable = seen.left.get(path)?.n === n;
  const done = processed(seen, n, path);
  const file = merged(done, local);
  if (done.where.has(file)) return [done, false];
  // What stands at a path with undecided events is not known, so the disk says nothing there.
  if (!onDisk || tainted(done, paths, path)) return [done, true];
  const standing = done.at.get(path);
  if (standing === undefined) return [place(done, file, path), false];
  const again = resumable && done.again.get(standing) === local && !own(standing);
  return again || done.suspect.has(standing) ? [merge(done, standing, file), false] : [done, true];
}

/**
 * Whether the map says which file the disk shows at `path`, with the bytes `hash` there. It does not
 * while an event there is undecided, when it holds no file there or one it knows only by what may be
 * a late echo, and when the device wrote the file there last and the bytes are others.
 */
export function knowsStanding(
  seen: Seen,
  paths: SeenPaths,
  path: VaultPath,
  hash: ContentHash,
): boolean {
  const standing = seen.at.get(path);
  if (standing === undefined || seen.suspect.has(standing)) return false;
  if (tainted(seen, paths, path)) return false;
  const wrote = shelved(seen.wrote, standing);
  return wrote === undefined || wrote === hash;
}

/** The rename, taken for the user's, that last put the file standing at `path` there. */
export function broughtBy(
  seen: Seen,
  path: VaultPath,
): { readonly from: VaultPath; readonly to: VaultPath } | null {
  const standing = seen.at.get(path);
  const came = standing === undefined ? undefined : shelved(seen.came, standing);
  if (came === undefined || came.to !== path) return null;
  return seen.moves.some((m) => m.from === came.from && m.to === path) ? null : came;
}

/** Bytes were read of these files, so they are no late echo of the device's own. */
export function confirmed(seen: Seen, locals: ReadonlySet<LocalId>): Seen {
  const suspect = new Set([...seen.suspect].filter((local) => !locals.has(local)));
  return suspect.size === seen.suspect.size ? seen : { ...seen, suspect };
}

/** A listing of the vault is asked for. */
export function listing(seen: Seen): Seen {
  return { ...seen, sinceListing: [] };
}

/**
 * The listing is in (rule 29). A path an event received since names, or a folder of it, or one a step
 * touches (`skip`), is left as it is. A file the map did not know gets a new name, or is the one
 * `returning` gives for its path; a file the map has and the listing has not is nowhere.
 */
export function listed(
  seen: Seen,
  paths: SeenPaths,
  files: readonly VaultPath[],
  skip: (path: VaultPath) => boolean,
  returning: (path: VaultPath) => LocalId | null,
): Seen {
  const since = seen.sinceListing ?? [];
  const named = (path: VaultPath): boolean =>
    skip(path) ||
    since.some((event) => {
      const holds = (p: VaultPath): boolean => p === path || paths.isAncestor(p, path);
      return holds(event.path) || (event.kind === "rename" && holds(event.toPath));
    });
  const there = new Set(files);
  let next: Seen = { ...seen, sinceListing: null };
  for (const [path, local] of seen.at) {
    if (!there.has(path) && !named(path)) next = lift(next, local);
  }
  for (const path of files) {
    if (next.at.has(path) || named(path)) continue;
    const back = returning(path);
    if (back !== null && !next.where.has(back)) {
      next = place(next, back, path);
      continue;
    }
    const [minted, local] = mint(next);
    next = place(minted, local, path);
  }
  return next;
}
