/**
 * Planning the steps of a `group-move` (FR-033, FR-054, machine-interface section 5.5, "Applying a
 * folder move").
 *
 * Members are ordered so each target is vacated before a member moves onto it. A file blocks a
 * target when it sits at that path or at an ancestor or descendant of it. Members in a cycle, and
 * a member whose source is an ancestor or descendant of its own target, first move to a temporary
 * path outside the vault named from the entry's sequence and the member's index. Every temporary
 * member leaves first and arrives last, so the steps list holds an outbound step near the front and
 * an `at-temporary` step at the end for each of them.
 *
 * A member whose local content the server has not acknowledged never moves to a temporary path:
 * every member of its cycle is deferred instead, together with every member whose target depends on
 * the path a deferred member keeps (SP-332).
 */
import {
  type ContentHash,
  type ExpectedContent,
  type FileId,
  type GroupMoveStep,
  type PathPolicy,
  type Seq,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { relatedPaths } from "../path-keys.js";

/** One member to move, as the planner sees it. */
export interface MoveMember {
  readonly fileId: FileId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
  readonly expectedSource: ContentHash;
  /**
   * `absent`, or the content a waiting member's target already holds: a move onto identical
   * content completes by removing the source (table-h-interfaces rule 3).
   */
  readonly expectedTarget: ExpectedContent;
  /** The member's local content is not acknowledged, so it never leaves the vault. */
  readonly unacked: boolean;
  /** The entry's sequence and the member's index in it name its temporary path. */
  readonly seq: Seq;
  readonly index: number;
}

export interface GroupPlan {
  readonly steps: GroupMoveStep[];
  /** Members that cannot move now. They keep their paths and wait in a `waiting` group. */
  readonly deferred: MoveMember[];
}

/** The temporary path outside the vault for a member, from the sequence and member index. */
export function temporaryPathFor(seq: Seq, index: number): VaultPath {
  return `.sync-tmp/${seq}-${index}` as VaultPath;
}

/** True when a file at `a` blocks a file at `b`: the same path, or an ancestor or descendant. */
export function related(paths: PathPolicy, a: VaultPath, b: VaultPath): boolean {
  return paths.sameKey(a, b) || paths.isAncestor(a, b) || paths.isAncestor(b, a);
}

/** A step that moves a member within the vault, or through its temporary path when `temporary`. */
export function stepFor(
  member: MoveMember,
  temporary = false,
  state: GroupMoveStep["state"] = "pending",
): GroupMoveStep {
  return {
    fileId: member.fileId,
    fromPath: member.fromPath,
    toPath: member.toPath,
    temporaryPath: temporary ? temporaryPathFor(member.seq, member.index) : null,
    expectedSource: member.expectedSource,
    expectedTarget: member.expectedTarget,
    memberIndex: toSafeCount(member.index),
    state,
  };
}

/** A plain step for a member that waits. It keeps the member index that names its temporary path. */
export function waitingStep(
  fileId: FileId,
  fromPath: VaultPath,
  toPath: VaultPath,
  expectedSource: ContentHash,
  memberIndex: GroupMoveStep["memberIndex"],
): GroupMoveStep {
  return {
    fileId,
    fromPath,
    toPath,
    temporaryPath: null,
    expectedSource,
    expectedTarget: "absent",
    memberIndex,
    state: "pending",
  };
}

/** A step that removes a member's temporary copy and leaves the vault as it is (section 5.5). */
export function isDiscard(step: GroupMoveStep): boolean {
  return step.state === "discard";
}

/** A step that returns a member from its temporary path to its own source (section 5.5). */
export function isMoveBack(step: GroupMoveStep): boolean {
  return step.state === "at-temporary" && step.toPath === step.fromPath;
}

/** A step that sends a member out of the vault to its temporary path. */
export function isOutbound(step: GroupMoveStep): boolean {
  return step.state === "pending" && step.temporaryPath !== null;
}

/** Plans one group: the ordered steps, and the members that must wait. */
export function planGroup(members: readonly MoveMember[], paths: PathPolicy): GroupPlan {
  const rel = (a: VaultPath, b: VaultPath) => related(paths, a, b);
  const deferred = new Set<MoveMember>();
  for (const member of members) {
    if (member.unacked && rel(member.fromPath, member.toPath)) deferred.add(member);
  }
  for (let guard = 0; guard <= members.length; guard++) {
    closeOver(members, deferred, rel);
    const attempt = order(
      members.filter((m) => !deferred.has(m)),
      rel,
      paths,
    );
    if (attempt.kind === "ordered") {
      const temporary = [...attempt.temporary].sort((a, b) => a.index - b.index);
      return {
        steps: [
          ...temporary.map((m) => stepFor(m, true, "pending")),
          ...attempt.ordered.map((m) => stepFor(m)),
          ...temporary.map((m) => stepFor(m, true, "at-temporary")),
        ],
        deferred: members.filter((m) => deferred.has(m)),
      };
    }
    for (const member of attempt.cycle) deferred.add(member);
  }
  return { steps: [], deferred: [...members] };
}

/** Defers every member whose target depends on a path a deferred member keeps. */
function closeOver(
  members: readonly MoveMember[],
  deferred: Set<MoveMember>,
  rel: (a: VaultPath, b: VaultPath) => boolean,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const member of members) {
      if (deferred.has(member)) continue;
      if ([...deferred].some((d) => rel(d.fromPath, member.toPath))) {
        deferred.add(member);
        changed = true;
      }
    }
  }
}

type Attempt =
  | { readonly kind: "ordered"; readonly ordered: MoveMember[]; readonly temporary: MoveMember[] }
  /** A cycle that holds unacknowledged content, so it cannot be broken through a temporary path. */
  | { readonly kind: "cycle"; readonly cycle: MoveMember[] };

function order(
  live: readonly MoveMember[],
  rel: (a: VaultPath, b: VaultPath) => boolean,
  paths: PathPolicy,
): Attempt {
  const temporary = live.filter((m) => rel(m.fromPath, m.toPath));
  const left = live.filter((m) => !temporary.includes(m));
  const ordered: MoveMember[] = [];
  const waits = new Set(left);
  const sources = relatedPaths(paths, left, (member) => member.fromPath);
  const place = new Map(left.map((member, index) => [member, index] as const));
  const blockerOf = (candidate: MoveMember): MoveMember | undefined => {
    let first: MoveMember | undefined;
    for (const other of sources.near(candidate.toPath)) {
      if (other === candidate || !waits.has(other) || !rel(other.fromPath, candidate.toPath))
        continue;
      const before = first === undefined || (place.get(other) ?? 0) < (place.get(first) ?? 0);
      if (before) first = other;
    }
    return first;
  };
  while (left.length > 0) {
    const free = left.findIndex((candidate) => blockerOf(candidate) === undefined);
    if (free >= 0) {
      const [next] = left.splice(free, 1) as [MoveMember];
      waits.delete(next);
      ordered.push(next);
      continue;
    }
    // Every member left waits for another, so following the blockers finds a cycle.
    const walked: MoveMember[] = [];
    let at = left[0] as MoveMember;
    while (!walked.includes(at)) {
      walked.push(at);
      at = blockerOf(at) as MoveMember;
    }
    const cycle = walked.slice(walked.indexOf(at));
    if (cycle.some((m) => m.unacked)) return { kind: "cycle", cycle };
    const out = [...cycle].sort((a, b) => a.index - b.index)[0] as MoveMember;
    temporary.push(out);
    left.splice(left.indexOf(out), 1);
    waits.delete(out);
  }
  return { kind: "ordered", ordered, temporary };
}

/** The members of a `waiting` group: one plain step per member, retried together later. */
export function waitingIntent(
  intentId: VaultIntent["intentId"],
  steps: GroupMoveStep[],
): VaultIntent {
  const first = steps[0] as GroupMoveStep;
  return {
    intentId,
    action: "group-move",
    started: false,
    awaitingCopy: false,
    waiting: true,
    steps,
    nextStep: toSafeCount(0),
    fileId: null,
    path: first.fromPath,
    toPath: first.toPath,
    contentHash: null,
    expectedSource: first.expectedSource,
    expectedTarget: first.expectedTarget,
  };
}

/** The files of a group, each once, in step order. */
export function groupFiles(steps: readonly GroupMoveStep[]): FileId[] {
  return [...new Set(steps.map((step) => step.fileId))];
}

/**
 * Defers, in place, every member not yet applied whose target depends on a path in `staying`. A
 * member waiting at its temporary path is sent back to its source instead. Each deferred member
 * keeps its source, so the members that depend on it are deferred in turn.
 */
export function deferDependents(
  steps: GroupMoveStep[],
  staying: VaultPath[],
  paths: PathPolicy,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const file of groupFiles(steps)) {
      const own = steps.map((s, i) => [s, i] as const).filter(([s]) => s.fileId === file);
      if (own.some(([s]) => s.state === "deferred" || isDiscard(s) || isMoveBack(s))) continue;
      const last = own[own.length - 1];
      if (last === undefined) continue;
      const [final, finalIndex] = last;
      if (final.state === "done") continue;
      if (!staying.some((p) => related(paths, p, final.toPath))) continue;
      if (own.every(([s]) => s.state !== "done")) {
        for (const [s, i] of own) steps[i] = { ...s, state: "deferred" };
      } else {
        // Out of the vault already: it returns to its source, which it keeps.
        steps[finalIndex] = { ...final, toPath: final.fromPath };
      }
      staying.push(final.fromPath);
      changed = true;
    }
  }
}
