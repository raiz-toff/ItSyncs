/**
 * User Story 3: concurrent changes. Stale edits, merge rounds and conflict copies (T134: SP-061 to
 * SP-074).
 *
 * This file holds every scenario from SP-061 to SP-091.
 *
 * Merge rounds (SP-062 to SP-065). Every round merges the same inputs: the revision C2 derives from
 * (R1) as the base, A's own version C2, and the server's current content. A merge answered `stale`
 * leaves its merged content uncommitted, and the next round recomputes it from C2 against the new
 * current revision, so the device version every merge carries is C2 (FR-029, FR-035). A revival
 * after a stale merge is likewise based on R1 (SP-064, SP-284).
 *
 * The other ordering of SP-071, where B has already pulled G before its own conflict copy comes
 * back `already-present`, is in the scenario helper's tests, since an SP ID is declared once.
 *
 * Every scenario starts from the spec's baseline: epoch E1, head 100, A and B synced, and F (`F1`)
 * at `notes/a.md` at R1 holding C1. Assertions read true state, the ghost ledger, and the messages
 * that really crossed the wire, never what a machine says about itself.
 *
 * How a stale push is made. A's push of its edit is held on the network (`delayNextPush`) while B
 * edits F, so B's edit commits as R2 before A's push, still based on R1, reaches the server. The
 * server checks the base before it asks for content, so A's first push is answered `stale` at once.
 *
 * The merge policy. Every merge double answers only the merges a scenario scripts (`mergeOf`), and
 * any other merge is a "conflict". The device merges from the content of the revision its version
 * derives from, its own version and the server's current content, in that order, at F's path. A
 * scenario that needs only the server's validator to reject a merge output scripts the server's
 * double on its own (SP-068).
 *
 * Operation labels. `O1`, `O2` in the spec name A's operations in the order A makes them, while the
 * ledger numbers every device's operations together. So these scenarios find A's operations by kind
 * in what A really sent (`sentBy`), and name them in each assertion's description.
 */
import type { DeviceId, OperationResult, RevisionId, VaultPath } from "@obsidockd/protocol";
import {
  isValidAcknowledgement,
  type SentOperation,
  type TrueRevision,
  type TrueState,
  type WireRecord,
} from "@obsidockd/sim-kernel";
import { BASELINE_CONTENT, BASELINE_FILE, BASELINE_PATH } from "#src/baseline.js";
import { scenario } from "#src/scenario.js";
import {
  type Content,
  contentBytes,
  contentHash,
  type MergeScript,
  requestSent,
  responseArrived,
  responseSent,
  type World,
} from "#src/world.js";

const C1 = BASELINE_CONTENT;
const C2 = "content two";
const C3 = "content three";
const C4 = "content four, merged";
const C5 = "content five";
const C6 = "content six, merged again";
const C7 = "content seven";
const F: VaultPath = BASELINE_PATH;

/** Long enough for B's whole edit, push, upload and commit to land first. */
const HELD_MS = 3_000;

// The merge policy's script.

interface ScriptedMergeOf {
  readonly base: Content;
  readonly device: Content;
  readonly server: Content;
  readonly merged: Content;
}

/** Merges of F scripted to return `merged`, and every other merge a conflict. */
function mergeOf(...merges: readonly ScriptedMergeOf[]): MergeScript {
  return {
    merges: merges.map((merge) => ({
      input: {
        path: F,
        base: contentBytes(merge.base),
        device: contentBytes(merge.device),
        server: contentBytes(merge.server),
      },
      result: { kind: "merged", content: contentBytes(merge.merged) },
    })),
  };
}

/** The validator rejects this content at F. */
function rejecting(content: Content): NonNullable<MergeScript["validations"]>[number] {
  return {
    path: F,
    content: contentBytes(content),
    result: { kind: "rejected", reason: "scripted rejection" },
  };
}

// Making changes race.

/** A's next push is held on the network, so changes made meanwhile reach the server first. */
function delayNextPush(world: World, device: DeviceId = "A"): void {
  world.network.fault(
    { channel: "request", from: device, to: "server", kind: "push" },
    { kind: "delay", byMs: HELD_MS },
  );
}

/**
 * A edits F to C2 while B edits it to `bContent`, and B's edit commits as R2 first. Returns once
 * the result of A's push of O1, based on R1, has reached A.
 */
function staleAgainstR2(world: World, bContent: Content = C3): void {
  delayNextPush(world);
  world.deviceA.edit(F, C2);
  world.deviceB.edit(F, bContent);
  world.settleUntil(responseArrived("A", "push-result"));
}

// Reading the wire.

type Arrived = Extract<WireRecord, { event: "response-arrived" }>;

function pushResults(response: unknown): readonly OperationResult[] {
  const value = response as { kind?: string; results?: OperationResult[] };
  return value.kind === "push-result" ? (value.results ?? []) : [];
}

/** The decided results of an operation that reached a device, in arrival order. */
function resultsArrived(
  wire: readonly WireRecord[],
  device: DeviceId,
  operation: string,
): OperationResult[] {
  return wire
    .filter((record): record is Arrived => record.event === "response-arrived")
    .filter((record) => record.device === device)
    .flatMap((record) => pushResults(record.response))
    .filter((result) => result.operationId === operation && result.outcome !== "content-missing");
}

/** The single decided result of an operation that reached the device, or null. */
function resultOf(world: World, device: DeviceId, operation: string): OperationResult | null {
  const results = resultsArrived(world.run.wire, device, operation);
  return results.length > 0 ? (results[0] as OperationResult) : null;
}

/** The copy file a conflict-copy result names, from the result that reached the device. */
function copyNamed(world: World, operation: string | undefined, device: DeviceId = "A") {
  return operation === undefined ? undefined : resultOf(world, device, operation)?.copy;
}

// Reading the ledger and true state.

/** Each operation a device really sent, once, in the order first sent, optionally of one kind. */
function sentBy(world: World, device: DeviceId, kind?: string): SentOperation[] {
  const seen = new Set<string>();
  return world.run.ledger.log.sent.filter((sent) => {
    if (sent.device !== device || (kind !== undefined && sent.kind !== kind)) return false;
    if (seen.has(sent.operationId)) return false;
    seen.add(sent.operationId);
    return true;
  });
}

/** The revisions an operation's commit created. */
function revisionsOf(truth: TrueState, operation: string): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.operationId === operation);
}

/** A file's latest revision. */
function latestOf(truth: TrueState, file: string): TrueRevision | undefined {
  return truth.server.revisions
    .filter((revision) => revision.file === file)
    .reduce<TrueRevision | undefined>(
      (latest, revision) =>
        latest === undefined || revision.ordinal > latest.ordinal ? revision : latest,
      undefined,
    );
}

/** F's revision that B's edit with this content committed. */
function bRevision(truth: TrueState, world: World, content: Content): TrueRevision | undefined {
  const ids = new Set(sentBy(world, "B").map((sent) => sent.operationId as string));
  return truth.server.revisions.find(
    (revision) =>
      ids.has(revision.operationId) &&
      revision.file === BASELINE_FILE &&
      revision.contentHash === contentHash(content),
  );
}

/** The queue item of a device that holds this content, as its own or its device version. */
function queuedHolding(truth: TrueState, device: DeviceId, content: Content): boolean {
  const hash = contentHash(content);
  const local = truth.devices.find((candidate) => candidate.device === device);
  return (local?.queue ?? []).some(
    (item) => item.contentHash === hash || item.deviceVersionHash === hash,
  );
}

function conflictCopies(truth: TrueState): TrueRevision[] {
  return truth.server.revisions.filter((revision) => revision.entryKind === "conflict-copy");
}

/** Every device holds exactly the server's live files, each with its current content. */
function converged(truth: TrueState): boolean {
  const latest = new Map<string, TrueRevision>();
  for (const revision of truth.server.revisions) {
    const known = latest.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal)
      latest.set(revision.file, revision);
  }
  const live = [...latest.values()].filter((revision) => revision.state === "live");
  return truth.devices.every(
    (device) =>
      device.queue.length === 0 &&
      device.files.length === live.length &&
      live.every((revision) =>
        device.files.some(
          (file) => file.path === revision.path && file.contentHash === revision.contentHash,
        ),
      ),
  );
}

function expectConverged(world: World): void {
  world.settle();
  world.expect.that("A and B hold the server's live files and queue nothing", converged);
}

// T134: a stale edit.

scenario("SP-061", "a push based on R1 after B committed R2 is stale and keeps C2", (world) => {
  staleAgainstR2(world);
  const o1 = sentBy(world, "A", "edit")[0];
  const result = o1 === undefined ? null : resultOf(world, "A", o1.operationId);
  const r2 = bRevision(world.truth(), world, C3);

  world.expect.that("A pushed O1 as an edit of F based on R1 holding C2", () => {
    const truth = world.truth();
    const r1 = truth.server.revisions.find((revision) => revision.ordinal === 1);
    return (
      o1 !== undefined &&
      o1.file === BASELINE_FILE &&
      o1.base === r1?.revisionId &&
      o1.contentHash === contentHash(C2)
    );
  });
  world.expect.that(
    "the outcome of O1 is stale and names R2",
    () =>
      result?.outcome === "stale" &&
      r2 !== undefined &&
      result.revision?.revision === r2.revisionId,
  );
  world.expect.outcome(o1?.operationId ?? "O1", "stale");
  world.expect.that("O1 created no revision", (truth) =>
    o1 === undefined ? false : revisionsOf(truth, o1.operationId).length === 0,
  );
  world.expect.revisionsHolding(C2).toHaveLength(0);
  world.expect.journal().toHaveLength(2);
  world.expect.deviceFile("A", F).toHold(C2);
  world.expect.that("C2 is still queued on A", (truth) => queuedHolding(truth, "A", C2));
  world.expect.that("O1 is unacknowledged", (_truth, ledger) =>
    ledger.log.acknowledgements.every(
      (ack) => ack.operationId !== o1?.operationId || !isValidAcknowledgement(ack),
    ),
  );
  expectConverged(world);
});

// T134: merge rounds.

scenario(
  "SP-062",
  "a merge of C2 and C3 commits C4, keeps C2 and C3 in history, and clears A's edit",
  (world) => {
    staleAgainstR2(world);
    world.settle();
    const merge = sentBy(world, "A", "merge")[0];
    const r2 = bRevision(world.truth(), world, C3);

    world.expect.that(
      "A pushed merge O2 based on R2, with device version C2 and C4",
      () =>
        merge !== undefined &&
        r2 !== undefined &&
        merge.base === r2.revisionId &&
        merge.deviceVersionHash === contentHash(C2) &&
        merge.contentHash === contentHash(C4),
    );
    world.expect.outcome(merge?.operationId ?? "O2", "merged");
    world.expect.serverFile(F).toHold(C4);
    world.expect.that("C4 is F's current revision and C2 a history revision", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      const made = merge === undefined ? [] : revisionsOf(truth, merge.operationId);
      const deviceVersion = made.find((revision) => revision.role === "device-version");
      return (
        latest?.contentHash === contentHash(C4) &&
        latest.role === "merged" &&
        deviceVersion?.contentHash === contentHash(C2) &&
        deviceVersion.ordinal < latest.ordinal
      );
    });
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.revisionsHolding(C3).toHaveLength(1);
    world.expect.wire("the merge entry B pulled is marked auto-merged", (wire) =>
      wire.some(
        (record) =>
          record.event === "response-arrived" &&
          record.device === "B" &&
          record.response.kind === "pull-page" &&
          record.response.entries.some(
            (entry) => entry.kind === "merge" && entry.autoMerged === true,
          ),
      ),
    );
    world.expect.acknowledged(merge?.operationId ?? "O2");
    world.expect.queue("A").toHaveLength(0);
    world.expect.deviceFile("A", F).toHold(C4);
    world.expect.deviceFile("B", F).toHold(C4);
    expectConverged(world);
  },
  { world: { merge: mergeOf({ base: C1, device: C2, server: C3, merged: C4 }) } },
);

/**
 * A's next merge round is held on the network while B changes F, so B's change commits first and
 * the merge, based on the revision B replaced, is answered `stale`. Returns once that result has
 * reached A.
 */
function mergeStaleAgain(world: World, change: (world: World) => void): void {
  delayNextPush(world);
  change(world);
  world.settleUntil(responseArrived("A", "push-result"));
}

scenario(
  "SP-063",
  "a merge based on R2 after B committed R3 is stale, and A merges again against R3",
  (world) => {
    staleAgainstR2(world);
    mergeStaleAgain(world, () => world.deviceB.edit(F, C5));
    const [o2] = sentBy(world, "A", "merge");
    const result = o2 === undefined ? null : resultOf(world, "A", o2.operationId);
    const r2 = bRevision(world.truth(), world, C3);
    const r3 = bRevision(world.truth(), world, C5);

    world.expect.that(
      "A pushed merge O2 based on R2, with device version C2 and C4",
      () =>
        o2 !== undefined &&
        r2 !== undefined &&
        o2.base === r2.revisionId &&
        o2.deviceVersionHash === contentHash(C2) &&
        o2.contentHash === contentHash(C4),
    );
    world.expect.that(
      "the outcome of O2 is stale and names R3",
      () =>
        result?.outcome === "stale" &&
        r3 !== undefined &&
        result.revision?.revision === r3.revisionId,
    );
    world.expect.outcome(o2?.operationId ?? "O2", "stale");
    world.expect.that("O2 created no revision", (truth) =>
      o2 === undefined ? false : revisionsOf(truth, o2.operationId).length === 0,
    );
    world.expect.revisionsHolding(C4).toHaveLength(0);
    world.settle();
    const next = sentBy(world, "A", "merge")[1];

    world.expect.that(
      "A started another merge round against R3, from its device version C2",
      () =>
        next !== undefined &&
        r3 !== undefined &&
        next.base === r3.revisionId &&
        next.deviceVersionHash === contentHash(C2) &&
        next.contentHash === contentHash(C6),
    );
    world.expect.outcome(next?.operationId ?? "O3", "merged");
    world.expect.serverFile(F).toHold(C6);
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.revisionsHolding(C4).toHaveLength(0);
    expectConverged(world);
  },
  {
    world: {
      merge: mergeOf(
        { base: C1, device: C2, server: C3, merged: C4 },
        { base: C1, device: C2, server: C5, merged: C6 },
      ),
    },
  },
);

scenario(
  "SP-064",
  "a merge answered stale naming B's delete pushes C2 as an edit, which revives F",
  (world) => {
    staleAgainstR2(world);
    // B deletes F once A's merge is on the wire and held there, so A merges against R2 whatever
    // the effect timing, and B's delete commits before the merge arrives.
    delayNextPush(world);
    world.settleUntil(requestSent("A", "push"));
    world.deviceB.remove(F);
    world.settleUntil(responseArrived("A", "push-result"));
    const [o2] = sentBy(world, "A", "merge");
    const result = o2 === undefined ? null : resultOf(world, "A", o2.operationId);
    const r3 = (truth: TrueState) => latestOf(truth, BASELINE_FILE);

    world.expect.that(
      "the outcome of merge O2 is stale and names delete revision R3",
      (truth) =>
        result?.outcome === "stale" &&
        r3(truth)?.state === "deleted" &&
        result.revision?.revision === r3(truth)?.revisionId,
    );
    world.settle();
    const revival = sentBy(world, "A", "edit")[1];

    world.expect.that(
      "A pushed its version C2 as an edit based on R1, the revision C2 derives from",
      (truth) => {
        const r1 = truth.server.revisions.find((revision) => revision.ordinal === 1);
        return (
          revival !== undefined &&
          revival.file === BASELINE_FILE &&
          revival.contentHash === contentHash(C2) &&
          revival.base === r1?.revisionId
        );
      },
    );
    world.expect.outcome(revival?.operationId ?? "O3", "revived");
    world.expect.that(
      "F is live with C2",
      (truth) => r3(truth)?.state === "live" && r3(truth)?.contentHash === contentHash(C2),
    );
    world.expect.serverFile(F).toHold(C2);
    expectConverged(world);
  },
  { world: { merge: mergeOf({ base: C1, device: C2, server: C3, merged: C4 }) } },
);

scenario(
  "SP-065",
  "after 3 consecutive stale rounds A pushes a conflict copy, which is acknowledged",
  (world) => {
    // Round 1: the edit O1 is stale against R2. Rounds 2 and 3: each merge is stale too.
    staleAgainstR2(world);
    mergeStaleAgain(world, () => world.deviceB.edit(F, C5));
    mergeStaleAgain(world, () => world.deviceB.edit(F, C7));
    const merges = sentBy(world, "A", "merge");
    const rounds = [sentBy(world, "A", "edit")[0], ...merges].map((sent) =>
      sent === undefined ? null : resultOf(world, "A", sent.operationId)?.outcome,
    );

    world.expect.that(
      "A's edit received stale in 3 consecutive rounds",
      () => rounds.length === 3 && rounds.every((outcome) => outcome === "stale"),
    );
    world.settle();
    const copy = sentBy(world, "A", "conflict-copy")[0];
    const named = copyNamed(world, copy?.operationId);

    world.expect.that(
      "A then pushed no further merge, and pushed a conflict copy holding C2",
      () =>
        sentBy(world, "A", "merge").length === 2 &&
        copy !== undefined &&
        copy.contentHash === contentHash(C2),
    );
    world.expect.outcome(copy?.operationId ?? "O4", "conflict-copy");
    world.expect.acknowledged(copy?.operationId ?? "O4");
    world.expect.serverFile(F).toHold(C7);
    world.expect.serverFile(named?.path ?? "copy-path").toHold(C2);
    expectConverged(world);
  },
  {
    world: {
      merge: mergeOf(
        { base: C1, device: C2, server: C3, merged: C4 },
        { base: C1, device: C2, server: C5, merged: C6 },
      ),
    },
  },
);

scenario(
  "SP-066",
  "a merge policy conflict for F's type makes a conflict copy, and F keeps C3",
  (world) => {
    staleAgainstR2(world);
    world.settle();
    const copy = sentBy(world, "A", "conflict-copy")[0];
    const named = copyNamed(world, copy?.operationId);

    world.expect.that("A pushed no merge", () => sentBy(world, "A", "merge").length === 0);
    world.expect.that(
      "A pushed a conflict copy holding C2",
      () => copy !== undefined && copy.contentHash === contentHash(C2),
    );
    world.expect.outcome(copy?.operationId ?? "O2", "conflict-copy");
    world.expect.serverFile(F).toHold(C3);
    world.expect.that(
      "C2 is a new file at the copy path",
      (truth) =>
        named !== undefined &&
        named.path !== F &&
        named.file !== BASELINE_FILE &&
        latestOf(truth, named.file)?.contentHash === contentHash(C2),
    );
    world.expect.serverFile(named?.path ?? "copy-path").toHold(C2);
    expectConverged(world);
    world.expect.deviceFile("A", F).toHold(C3);
    world.expect.deviceFile("A", named?.path ?? "copy-path").toHold(C2);
  },
  { world: { merge: { opaquePaths: [F] } } },
);

scenario(
  "SP-067",
  "merge output A's validator rejects is never pushed, and a conflict copy is",
  (world) => {
    staleAgainstR2(world);
    world.settle();
    const copy = sentBy(world, "A", "conflict-copy")[0];
    // The copy must come from the validator's rejection, not from a conflict for another reason.
    const calls = world.run.policyCalls.filter((call) => call.device === "A");
    const merged = calls.findIndex(
      (call) =>
        call.kind === "merge" && call.result === "merged" && call.contentHash === contentHash(C4),
    );
    const rejected = calls.findIndex(
      (call, index) =>
        index > merged &&
        call.kind === "validate" &&
        call.contentHash === contentHash(C4) &&
        call.result === "rejected",
    );

    world.expect.that(
      "A's merge interface returned C4, and A's validator then rejected C4",
      () => merged >= 0 && rejected > merged,
    );
    world.expect.that(
      "A pushed no merge operation",
      () => sentBy(world, "A", "merge").length === 0,
    );
    world.expect.that(
      "A pushed a conflict copy holding C2",
      () => copy !== undefined && copy.contentHash === contentHash(C2),
    );
    world.expect.outcome(copy?.operationId ?? "O2", "conflict-copy");
    world.expect.revisionsHolding(C4).toHaveLength(0);
    world.expect.serverFile(F).toHold(C3);
    expectConverged(world);
  },
  {
    world: {
      merge: {
        ...mergeOf({ base: C1, device: C2, server: C3, merged: C4 }),
        validations: [rejecting(C4)],
      },
    },
  },
);

scenario(
  "SP-068",
  "merge content the server's validator rejects is merge-rejected, then copied",
  (world) => {
    staleAgainstR2(world);
    world.settle();
    const merge = sentBy(world, "A", "merge")[0];
    const copy = sentBy(world, "A", "conflict-copy")[0];
    const result = merge === undefined ? null : resultOf(world, "A", merge.operationId);

    world.expect.that(
      "A pushed merge O2 with merged content C4",
      () => merge !== undefined && merge.contentHash === contentHash(C4),
    );
    world.expect.that(
      "the outcome of O2 is merge-rejected",
      () => result?.outcome === "merge-rejected",
    );
    world.expect.outcome(merge?.operationId ?? "O2", "merge-rejected");
    world.expect.that("O2 created no revision", (truth) =>
      merge === undefined ? false : revisionsOf(truth, merge.operationId).length === 0,
    );
    world.expect.revisionsHolding(C4).toHaveLength(0);
    world.expect.that("A then pushed a conflict copy holding C2", (_truth, ledger) => {
      const sentAt = (id: string | undefined) =>
        ledger.log.sent.findIndex((sent) => sent.operationId === id);
      return (
        copy !== undefined &&
        copy.contentHash === contentHash(C2) &&
        sentAt(copy.operationId) > sentAt(merge?.operationId)
      );
    });
    world.expect.outcome(copy?.operationId ?? "O3", "conflict-copy");
    world.expect.serverFile(F).toHold(C3);
    expectConverged(world);
  },
  {
    world: {
      merge: mergeOf({ base: C1, device: C2, server: C3, merged: C4 }),
      serverMerge: {
        ...mergeOf({ base: C1, device: C2, server: C3, merged: C4 }),
        validations: [rejecting(C4)],
      },
    },
  },
);

scenario(
  "SP-069",
  "base content no longer retained on the server or on A makes a conflict copy",
  (world) => {
    // A's edit waits behind a pull that is held while B commits R2, so A passes R2 first and its
    // cursor reaches 101 before O1 is sent: the floor can then pass R1 without passing A.
    world.network.fault(
      { channel: "request", from: "A", to: "server", kind: "pull" },
      { kind: "delay", byMs: HELD_MS },
    );
    world.deviceA.resumeSync();
    world.deviceB.edit(F, C3);
    world.deviceA.edit(F, C2);
    world.settleUntil(responseArrived("A", "pull-page"));
    // Retention removes C1, R1's content, once the floor passes R1 at 100.
    world.server.retainAsBase(C1, 100n);
    world.server.runRetention(101n);
    world.expect.that("the server no longer holds C1", (truth) =>
      truth.server.blobs.every((blob) => blob.contentHash !== contentHash(C1)),
    );
    world.expect.that("A holds no copy of C1", (truth) => {
      const a = truth.devices.find((device) => device.device === "A");
      if (a === undefined) return false;
      return (
        a.files.every((file) => file.contentHash !== contentHash(C1)) &&
        a.staged.every((staged) => staged.contentHash !== contentHash(C1))
      );
    });
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];
    const copy = sentBy(world, "A", "conflict-copy")[0];

    world.expect.that(
      "A's edit O1 received stale",
      () => edit !== undefined && resultOf(world, "A", edit.operationId)?.outcome === "stale",
    );
    world.expect.that("A pushed no merge", () => sentBy(world, "A", "merge").length === 0);
    world.expect.that(
      "A pushed a conflict copy holding C2",
      () => copy !== undefined && copy.contentHash === contentHash(C2),
    );
    world.expect.outcome(copy?.operationId ?? "O2", "conflict-copy");
    world.expect.serverFile(F).toHold(C3);
    expectConverged(world);
  },
  { world: { merge: mergeOf({ base: C1, device: C2, server: C3, merged: C4 }) } },
);

// T134: identical content and conflict copies.

scenario(
  "SP-070",
  "a push of C2 after B committed C2 is already-present and A's base becomes R2",
  (world) => {
    staleAgainstR2(world, C2);
    const o1 = sentBy(world, "A", "edit")[0];
    const result = o1 === undefined ? null : resultOf(world, "A", o1.operationId);
    const r2 = bRevision(world.truth(), world, C2);

    world.expect.that(
      "the outcome of O1 is already-present and names R2",
      () =>
        result?.outcome === "already-present" &&
        r2 !== undefined &&
        result.revision?.revision === r2.revisionId,
    );
    world.expect.outcome(o1?.operationId ?? "O1", "already-present");
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.journal().toHaveLength(2);
    world.expect.that("no conflict copy exists", (truth) => conflictCopies(truth).length === 0);
    world.settle();
    world.expect.that(
      "A's base for F is R2",
      () => world.run.bindingOf("A", BASELINE_FILE)?.base.revision === r2?.revisionId,
    );
    world.expect.journal().toHaveLength(2);
    expectConverged(world);
  },
);

scenario(
  "SP-071",
  "a second conflict copy of C2 for F is already-present naming copy G",
  (world) => {
    // C commits C3 as R2 while the edits of C2 from A and from B are held, so both are stale. B's
    // conflict copy is then held while A's creates G, so it reaches the server before B pulls G.
    delayNextPush(world, "A");
    delayNextPush(world, "B");
    world.network.fault(
      { channel: "request", from: "B", to: "server", kind: "push", nth: 2 },
      { kind: "delay", byMs: HELD_MS },
    );
    world.deviceA.edit(F, C2);
    world.deviceB.edit(F, C2);
    world.device("C").edit(F, C3);
    world.settle();
    const fromA = sentBy(world, "A", "conflict-copy")[0];
    const fromB = sentBy(world, "B", "conflict-copy")[0];
    const g = copyNamed(world, fromA?.operationId);
    const named = copyNamed(world, fromB?.operationId, "B");

    world.expect.outcome(fromA?.operationId ?? "O2", "conflict-copy");
    world.expect.that(
      "A's conflict copy O2 holding C2 created copy file G",
      (truth) =>
        fromA?.contentHash === contentHash(C2) &&
        g !== undefined &&
        latestOf(truth, g.file)?.contentHash === contentHash(C2),
    );
    world.expect.that(
      "B's different conflict copy O3 holds C2 for F",
      () =>
        fromB !== undefined &&
        fromB.operationId !== fromA?.operationId &&
        fromB.file === BASELINE_FILE &&
        fromB.contentHash === contentHash(C2),
    );
    world.expect.outcome(fromB?.operationId ?? "O3", "already-present");
    world.expect.that(
      "the result of O3 names G",
      () =>
        named !== undefined &&
        g !== undefined &&
        named.file === g.file &&
        named.path === g.path &&
        named.revision.revision === g.revision.revision,
    );
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.that("no further copy exists", (truth) => conflictCopies(truth).length === 1);
    expectConverged(world);
  },
  { world: { devices: ["A", "B", "C"] } },
);

scenario(
  "SP-072",
  "a conflict copy of C2 after B committed C2 is already-present naming F's revision",
  (world) => {
    staleAgainstR2(world);
    // A's conflict copy is held while B commits C2 as F's current content, R3.
    delayNextPush(world);
    world.deviceB.edit(F, C2);
    world.settle();
    const copy = sentBy(world, "A", "conflict-copy")[0];
    const result = copy === undefined ? null : resultOf(world, "A", copy.operationId);
    const r3 = bRevision(world.truth(), world, C2);

    world.expect.that(
      "A pushed a conflict copy holding C2",
      () => copy !== undefined && copy.contentHash === contentHash(C2),
    );
    world.expect.outcome(copy?.operationId ?? "O2", "already-present");
    world.expect.that(
      "the result names F's current revision, R3",
      (truth) =>
        result !== null &&
        r3 !== undefined &&
        result.revision?.revision === r3.revisionId &&
        latestOf(truth, BASELINE_FILE)?.revisionId === r3.revisionId,
    );
    world.expect.that("no copy was created", (truth) => conflictCopies(truth).length === 0);
    world.expect.revisionsHolding(C2).toHaveLength(1);
    world.expect.serverFile(F).toHold(C2);
    expectConverged(world);
  },
  { world: { merge: { opaquePaths: [F] } } },
);

scenario(
  "SP-073",
  "a local change made while a conflict copy was in flight becomes an edit of copy G",
  (world) => {
    staleAgainstR2(world);
    // The conflict copy's first push asks for C2 and its second creates G. The user saves C5 once
    // that result is sent and before it reaches A.
    world.settleUntil(responseSent("A", "push-result", 2));
    const copy = sentBy(world, "A", "conflict-copy")[0];
    world.expect.wire(
      "the result conflict-copy is on its way to A, and has not arrived",
      (wire) =>
        wire.some(
          (record) =>
            record.event === "response-sent" &&
            record.device === "A" &&
            pushResults(record.response).some(
              (result) =>
                result.operationId === copy?.operationId && result.outcome === "conflict-copy",
            ),
        ) && resultsArrived(wire, "A", copy?.operationId ?? "").length === 0,
    );
    world.expect.that(
      "A pushed a conflict copy holding C2",
      () => copy !== undefined && copy.contentHash === contentHash(C2),
    );
    world.deviceA.edit(F, C5);
    world.settleUntil(responseArrived("A", "push-result"));
    const g = copyNamed(world, copy?.operationId);

    world.expect.that(
      "the result names copy file G",
      () =>
        copy !== undefined &&
        resultOf(world, "A", copy.operationId)?.outcome === "conflict-copy" &&
        g !== undefined &&
        g.file !== BASELINE_FILE,
    );
    world.settle();
    const next = sentBy(world, "A", "edit").find((sent) => sent.contentHash === contentHash(C5));

    world.expect.that(
      "A's next edit, of C5, targets G with G's revision as its base",
      () =>
        next !== undefined &&
        g !== undefined &&
        next.file === g.file &&
        next.base === g.revision.revision,
    );
    world.expect.outcome(next?.operationId ?? "O3", "committed");
    world.expect.deviceFile("A", F).toHold(C3);
    world.expect.serverFile(F).toHold(C3);
    world.expect.serverFile(g?.path ?? "copy-path").toHold(C5);
    world.expect.that(
      "C2 stays in G's history",
      (truth) =>
        g !== undefined &&
        truth.server.revisions.some(
          (revision) => revision.file === g.file && revision.contentHash === contentHash(C2),
        ),
    );
    expectConverged(world);
  },
  { world: { merge: { opaquePaths: [F] } } },
);

scenario(
  "SP-074",
  "a local change made while a merge was in flight is kept and based on C2's revision",
  (world) => {
    staleAgainstR2(world);
    // The merge's first push asks for the merged content, and its second commits it. The user
    // changes the local file once that result is sent and before it reaches A.
    world.settleUntil(responseSent("A", "push-result", 2));
    const merge = sentBy(world, "A", "merge")[0];
    world.expect.that(
      "A pushed merge O2 from device version C2",
      () => merge !== undefined && merge.deviceVersionHash === contentHash(C2),
    );
    world.expect.wire(
      "the result merged is on its way to A, and has not arrived",
      (wire) =>
        wire.some(
          (record) =>
            record.event === "response-sent" &&
            record.device === "A" &&
            pushResults(record.response).some(
              (result) => result.operationId === merge?.operationId && result.outcome === "merged",
            ),
        ) && resultsArrived(wire, "A", merge?.operationId ?? "").length === 0,
    );
    world.deviceA.edit(F, C5);
    world.settleUntil(responseArrived("A", "push-result"));

    world.expect.that(
      "the result merged has reached A",
      () => merge !== undefined && resultOf(world, "A", merge.operationId)?.outcome === "merged",
    );
    world.expect.deviceFile("A", F).toHold(C5);
    world.settle();
    const deviceVersion = (truth: TrueState): RevisionId | undefined =>
      merge === undefined
        ? undefined
        : revisionsOf(truth, merge.operationId).find(
            (revision) =>
              revision.role === "device-version" && revision.contentHash === contentHash(C2),
          )?.revisionId;
    const next = sentBy(world, "A").find(
      (sent) => sent.kind === "edit" && sent.contentHash === contentHash(C5),
    );

    world.expect.that("A never wrote the merged content C4", (truth) => {
      const a = truth.devices.find((device) => device.device === "A");
      if (a === undefined) return false;
      return (
        a.files.every((file) => file.contentHash !== contentHash(C4)) &&
        a.removals.every((removal) => removal.contentHash !== contentHash(C4))
      );
    });
    world.expect.that(
      "A queued an edit of C5 based on the history revision holding C2",
      (truth) => next !== undefined && next.base === deviceVersion(truth),
    );
    expectConverged(world);
  },
  {
    world: {
      merge: mergeOf(
        { base: C1, device: C2, server: C3, merged: C4 },
        { base: C2, device: C5, server: C4, merged: C6 },
      ),
    },
  },
);

// ---------------------------------------------------------------------------------------------
// T135 and T136: concurrent creates, deletes, held deletes, server-origin changes and file restore
// (SP-075 to SP-091).
//
// A held delete is scripted by file (`server.holdDeletesOf`), since the guard is asked before a
// scenario could know the operation ID a device or the server generates. A device that has not yet
// heard of a change is made with a held push (`delayNextPush`), as above.
// ---------------------------------------------------------------------------------------------

import {
  type FileId,
  type HoldId,
  holdIdFromBytes,
  type OperationId,
  type PresentedEntry,
} from "@obsidockd/protocol";
import { SCRIPTED_VAULT } from "@obsidockd/sim-kernel";
import { BASELINE_EPOCH, BASELINE_REVISION } from "#src/baseline.js";

const N = "daily/n.md" as VaultPath;
const HOLD: HoldId = holdIdFromBytes(new Uint8Array(16).fill(0x4d));

/** The latest revision of every file whose latest revision is live at this path. */
function liveAt(truth: TrueState, path: string): TrueRevision[] {
  const files = new Set(truth.server.revisions.map((revision) => revision.file));
  return [...files]
    .map((file) => latestOf(truth, file))
    .filter(
      (revision): revision is TrueRevision =>
        revision !== undefined && revision.path === path && revision.state === "live",
    );
}

/** A file's revisions in the deleted state, F's by default. */
function deleteRevisions(truth: TrueState, file: string = BASELINE_FILE): TrueRevision[] {
  return truth.server.revisions.filter(
    (revision) => revision.file === file && revision.state === "deleted",
  );
}

/** Every journal entry a device pulled, as it crossed the wire. */
function entriesPulled(wire: readonly WireRecord[], device: DeviceId): PresentedEntry[] {
  return wire
    .filter((record): record is Arrived => record.event === "response-arrived")
    .filter((record) => record.device === device)
    .flatMap((record) => (record.response.kind === "pull-page" ? record.response.entries : []));
}

/** The missing items a device's store durably holds. */
function missingOn(world: World, device: DeviceId) {
  const snapshot = world.run.deviceDoubles(device).store.load();
  return "missing" in snapshot ? snapshot.missing : [];
}

/** The blocked items a device's store durably holds. */
function blockedOn(world: World, device: DeviceId) {
  const snapshot = world.run.deviceDoubles(device).store.load();
  return "blocked" in snapshot ? snapshot.blocked : [];
}

/** A's delete of F is answered `delete-held` under HOLD, and nothing else happens meanwhile. */
function heldDelete(world: World): string | undefined {
  world.server.holdDeletesOf(BASELINE_FILE, HOLD);
  world.deviceA.remove(F);
  world.settle();
  return sentBy(world, "A", "delete")[0]?.operationId;
}

// T135: concurrent creates.

scenario(
  "SP-075",
  "B's create of identical content at a path A created is already-present naming A's file",
  (world) => {
    delayNextPush(world, "B");
    world.deviceA.create(N, C2);
    world.deviceB.create(N, C2);
    world.settle();
    const fromA = sentBy(world, "A", "create")[0];
    const fromB = sentBy(world, "B", "create")[0];
    const result = fromB === undefined ? null : resultOf(world, "B", fromB.operationId);
    const aFile = (truth: TrueState) =>
      fromA === undefined ? undefined : revisionsOf(truth, fromA.operationId)[0]?.file;

    world.expect.outcome(fromA?.operationId ?? "O1", "committed");
    world.expect.that(
      "B pushed a create at daily/n.md holding C2",
      () => fromB !== undefined && fromB.path === N && fromB.contentHash === contentHash(C2),
    );
    world.expect.outcome(fromB?.operationId ?? "O2", "already-present");
    world.expect.that(
      "the result of B's create names A's file ID",
      (truth) => result !== null && aFile(truth) !== undefined && result.file === aFile(truth),
    );
    world.expect.that("B's create created no revision", (truth) =>
      fromB === undefined ? false : revisionsOf(truth, fromB.operationId).length === 0,
    );
    world.expect.that("exactly one file exists at daily/n.md", (truth) => {
      const files = new Set(
        truth.server.revisions.filter((revision) => revision.path === N).map((r) => r.file),
      );
      return files.size === 1 && liveAt(truth, N).length === 1;
    });
    world.expect.serverFile(N).toHold(C2);
    world.expect.that("no conflict copy exists", (truth) => conflictCopies(truth).length === 0);
    expectConverged(world);
  },
);

scenario(
  "SP-076",
  "B's create of different content at a path A created becomes a conflict copy",
  (world) => {
    delayNextPush(world, "B");
    world.deviceA.create(N, C2);
    world.deviceB.create(N, C3);
    world.settle();
    const fromA = sentBy(world, "A", "create")[0];
    const fromB = sentBy(world, "B", "create")[0];
    const named = copyNamed(world, fromB?.operationId, "B");

    world.expect.outcome(fromA?.operationId ?? "O1", "committed");
    world.expect.that(
      "B pushed a create at daily/n.md holding C3",
      () => fromB !== undefined && fromB.path === N && fromB.contentHash === contentHash(C3),
    );
    world.expect.outcome(fromB?.operationId ?? "O2", "conflict-copy");
    world.expect.serverFile(N).toHold(C2);
    world.expect.that(
      "C3 is a new file at the copy path",
      (truth) =>
        named !== undefined &&
        named.path !== N &&
        latestOf(truth, named.file)?.contentHash === contentHash(C3) &&
        liveAt(truth, N).every((revision) => revision.file !== named.file),
    );
    world.expect.serverFile(named?.path ?? "copy-path").toHold(C3);
    expectConverged(world);
    world.expect.deviceFile("B", N).toHold(C2);
    world.expect.deviceFile("B", named?.path ?? "copy-path").toHold(C3);
  },
);

scenario(
  "SP-077",
  "a create at another spelling of a live file's path is a path collision, and A is told",
  (world) => {
    const upper = "Daily/N.md" as VaultPath;
    world.deviceB.create(upper, C3);
    world.settle();
    world.expect.serverFile(upper).toHold(C3);
    world.expect.that(
      "the path interface gives daily/n.md and Daily/N.md one canonical key",
      () => world.run.paths.sameKey(N, upper) && N !== upper,
    );
    world.deviceA.create(N, C2);
    world.settle();
    const create = sentBy(world, "A", "create")[0];

    world.expect.that(
      "A pushed a create at daily/n.md holding C2",
      () => create !== undefined && create.path === N && create.contentHash === contentHash(C2),
    );
    world.expect.outcome(create?.operationId ?? "O2", "path-collision");
    world.expect.that("no file is created", (truth) =>
      create === undefined
        ? false
        : revisionsOf(truth, create.operationId).length === 0 && liveAt(truth, N).length === 0,
    );
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.serverFile(upper).toHold(C3);
    world.expect.deviceFile("A", N).toHold(C2);
    world.expect.userNotified("A", "blocked-item", "path-collision");
  },
);

scenario(
  "SP-078",
  "a create at a path the path interface rejects is path-rejected, and A's file stays",
  (world) => {
    const bad = "bad:name.md" as VaultPath;
    world.deviceA.create(bad, C2);
    world.settle();
    const create = sentBy(world, "A", "create")[0];

    world.expect.that(
      "A pushed a create at bad:name.md holding C2",
      () => create !== undefined && create.path === bad && create.contentHash === contentHash(C2),
    );
    world.expect.outcome(create?.operationId ?? "O1", "path-rejected");
    world.expect.that("no file is created", (truth) =>
      create === undefined
        ? false
        : revisionsOf(truth, create.operationId).length === 0 && liveAt(truth, bad).length === 0,
    );
    world.expect.revisionsHolding(C2).toHaveLength(0);
    world.expect.journal().toHaveLength(1);
    world.expect.deviceFile("A", bad).toHold(C2);
    world.expect.that("A keeps the refused create as a blocked item at its path", () =>
      blockedOn(world, "A").some((item) => item.path === bad && item.reason === "path-rejected"),
    );
  },
  { world: { paths: { rejected: ["bad:name.md"] } } },
);

// T135: deletes.

scenario(
  "SP-079",
  "a delete based on R1 commits a restorable delete revision and keeps C1 in history",
  (world) => {
    world.deviceA.remove(F);
    world.settle();
    const remove = sentBy(world, "A", "delete")[0];

    world.expect.that(
      "A pushed a delete of F based on R1",
      () =>
        remove !== undefined && remove.file === BASELINE_FILE && remove.base === BASELINE_REVISION,
    );
    world.expect.outcome(remove?.operationId ?? "O1", "committed");
    world.expect.that("F's latest revision is the delete revision", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest !== undefined &&
        latest.state === "deleted" &&
        latest.entryKind === "delete" &&
        latest.operationId === remove?.operationId
      );
    });
    world.expect.that("R1 holding C1 stays in history, and C1 stays readable", (truth) => {
      const r1 = truth.server.revisions.find((r) => r.revisionId === BASELINE_REVISION);
      return (
        r1?.contentHash === contentHash(C1) &&
        r1.state === "live" &&
        truth.server.blobs.some((blob) => blob.contentHash === contentHash(C1) && blob.readable)
      );
    });
    world.expect.serverFile(F).toBeAbsent();
    expectConverged(world);
    world.expect.deviceFile("B", F).toBeAbsent();

    // The delete is restorable: the owner restores R1, and F is live again holding C1.
    world.owner.decide("restore-file", BASELINE_REVISION);
    world.settle();
    world.expect.that("restoring R1 makes F live again, holding C1 at its path", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest !== undefined &&
        latest.revisionId !== BASELINE_REVISION &&
        latest.state === "live" &&
        latest.path === F &&
        latest.contentHash === contentHash(C1)
      );
    });
    world.expect.serverFile(F).toHold(C1);
    expectConverged(world);
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.deviceFile("B", F).toHold(C1);
  },
);

scenario(
  "SP-080",
  "a delete based on R1 after B committed R2 is delete-stale, and A gets C2 back",
  (world) => {
    delayNextPush(world);
    world.deviceA.remove(F);
    world.deviceB.edit(F, C2);
    world.settleUntil(responseArrived("A", "push-result"));
    const remove = sentBy(world, "A", "delete")[0];

    world.expect.that(
      "A pushed a delete of F based on R1",
      () =>
        remove !== undefined && remove.file === BASELINE_FILE && remove.base === BASELINE_REVISION,
    );
    world.expect.that(
      "the outcome of the delete is delete-stale",
      () => resultOf(world, "A", remove?.operationId ?? "")?.outcome === "delete-stale",
    );
    world.expect.outcome(remove?.operationId ?? "O1", "delete-stale");
    world.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
    world.expect.serverFile(F).toHold(C2);
    world.expect.that("a conflict note for F is journaled", (truth) =>
      truth.server.journal.some(
        (entry) => entry.kind === "conflict-note" && entry.operationId === remove?.operationId,
      ),
    );
    world.settle();
    world.expect.deviceFile("A", F).toHold(C2);
    expectConverged(world);
  },
);

scenario(
  "SP-081",
  "a delete based on R1 after B's delete is committed is already-present",
  (world) => {
    delayNextPush(world);
    world.deviceA.remove(F);
    world.deviceB.remove(F);
    world.settleUntil(responseArrived("A", "push-result"));
    const fromA = sentBy(world, "A", "delete")[0];
    const fromB = sentBy(world, "B", "delete")[0];

    world.expect.outcome(fromB?.operationId ?? "O2", "committed");
    world.expect.that(
      "A pushed a delete of F based on R1",
      () => fromA !== undefined && fromA.file === BASELINE_FILE && fromA.base === BASELINE_REVISION,
    );
    world.expect.outcome(fromA?.operationId ?? "O1", "already-present");
    world.expect.that("A's delete created no revision", (truth) =>
      fromA === undefined ? false : revisionsOf(truth, fromA.operationId).length === 0,
    );
    world.expect.that(
      "F has R1 and B's delete revision only",
      (truth) =>
        truth.server.revisions.filter((revision) => revision.file === BASELINE_FILE).length === 2 &&
        deleteRevisions(truth).length === 1,
    );
    world.expect.journal().toHaveLength(2);
    expectConverged(world);
  },
);

// T135: held deletes.

scenario(
  "SP-082",
  "a delete the guard holds is delete-held, F stays live, and A records a missing item",
  (world) => {
    const remove = heldDelete(world);
    const result = remove === undefined ? null : resultOf(world, "A", remove);

    world.expect.that("A pushed a delete of F based on R1", () =>
      sentBy(world, "A", "delete").some(
        (sent) => sent.file === BASELINE_FILE && sent.base === BASELINE_REVISION,
      ),
    );
    world.expect.that(
      "the outcome is delete-held with the hold ID",
      () => result?.outcome === "delete-held" && result.holdId === HOLD,
    );
    world.expect.outcome(remove ?? "O1", "delete-held");
    world.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
    world.expect.serverFile(F).toHold(C1);
    world.expect.journal().toHaveLength(1);
    world.expect.queue("A").toHaveLength(0);
    world.expect.that("A records a missing item for F with the hold ID", () =>
      missingOn(world, "A").some((item) => item.fileId === BASELINE_FILE && item.holdId === HOLD),
    );
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.deviceFile("B", F).toHold(C1);
  },
);

scenario(
  "SP-083",
  "accepting a held delete after B committed R2 journals a conflict note, and A gets C2",
  (world) => {
    const remove = heldDelete(world);
    world.deviceB.edit(F, C2);
    world.settle();
    world.expect.outcome(remove ?? "O1", "delete-held");
    world.expect.serverFile(F).toHold(C2);
    world.expect.that("A still has its missing item with the hold ID", () =>
      missingOn(world, "A").some((item) => item.fileId === BASELINE_FILE && item.holdId === HOLD),
    );
    world.expect.deviceFile("A", F).toBeAbsent();
    world.owner.decide("accept-hold", HOLD);
    world.settle();

    world.expect.that(
      "no delete revision is created",
      (truth) => deleteRevisions(truth).length === 0,
    );
    world.expect.serverFile(F).toHold(C2);
    world.expect.that("a conflict note naming the hold is journaled", (truth) =>
      truth.server.journal.some(
        (entry) => entry.kind === "conflict-note" && entry.operationId === remove,
      ),
    );
    world.expect.wire("A pulled the conflict note naming the hold", (wire) =>
      entriesPulled(wire, "A").some(
        (entry) =>
          entry.kind === "conflict-note" && entry.holdId === HOLD && entry.file === BASELINE_FILE,
      ),
    );
    world.expect.that("A cleared its missing item", () => missingOn(world, "A").length === 0);
    world.expect.deviceFile("A", F).toHold(C2);
    expectConverged(world);
  },
);

scenario(
  "SP-084",
  "accepting a held delete of an unchanged F commits it, and every device applies it",
  (world) => {
    const remove = heldDelete(world);
    world.expect.outcome(remove ?? "O1", "delete-held");
    const head = world.run.head();
    world.owner.decide("accept-hold", HOLD);
    world.settle();

    world.expect.that("a delete revision of F is committed at a new sequence number", (truth) => {
      const deletes = deleteRevisions(truth);
      return (
        deletes.length === 1 &&
        (deletes[0] as TrueRevision).seq > head &&
        latestOf(truth, BASELINE_FILE)?.state === "deleted"
      );
    });
    world.expect.serverFile(F).toBeAbsent();
    for (const device of ["A", "B"] as const) {
      world.expect.wire(`${device} pulled the delete`, (wire) =>
        entriesPulled(wire, device).some(
          (entry) =>
            entry.kind === "delete" &&
            entry.revisions.some((r) => r.file === BASELINE_FILE && r.state === "deleted"),
        ),
      );
    }
    world.expect.deviceFile("A", F).toBeAbsent();
    world.expect.deviceFile("B", F).toBeAbsent();
    world.expect.that("A cleared its missing item", () => missingOn(world, "A").length === 0);
    expectConverged(world);
  },
);

scenario(
  "SP-085",
  "restoring a held delete journals hold-resolved, and A downloads F back",
  (world) => {
    const remove = heldDelete(world);
    world.expect.outcome(remove ?? "O1", "delete-held");
    world.owner.decide("restore-hold", HOLD);
    world.settle();

    world.expect.that("a hold-resolved entry is journaled", (truth) =>
      truth.server.journal.some((entry) => entry.kind === "hold-resolved"),
    );
    world.expect.wire("A pulled the hold-resolved entry naming the hold", (wire) =>
      entriesPulled(wire, "A").some(
        (entry) =>
          entry.kind === "hold-resolved" && entry.holdId === HOLD && entry.file === BASELINE_FILE,
      ),
    );
    world.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.that("A cleared its missing item", () => missingOn(world, "A").length === 0);
    expectConverged(world);
  },
);

// T135: revival.

scenario(
  "SP-086",
  "an edit based on R1 after B's delete is revived, and the delete stays in history",
  (world) => {
    delayNextPush(world);
    world.deviceA.edit(F, C2);
    world.deviceB.remove(F);
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];
    const fromB = sentBy(world, "B", "delete")[0];

    world.expect.outcome(fromB?.operationId ?? "O2", "committed");
    world.expect.that(
      "A pushed edit O1 of F based on R1 holding C2",
      () =>
        edit !== undefined &&
        edit.file === BASELINE_FILE &&
        edit.base === BASELINE_REVISION &&
        edit.contentHash === contentHash(C2),
    );
    world.expect.outcome(edit?.operationId ?? "O1", "revived");
    world.expect.serverFile(F).toHold(C2);
    world.expect.that("F is live at notes/a.md with C2", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest?.path === F && latest.state === "live" && latest.contentHash === contentHash(C2)
      );
    });
    world.expect.that("B's delete revision stays in history", (truth) => {
      const deletes = deleteRevisions(truth);
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        deletes.length === 1 &&
        deletes[0]?.operationId === fromB?.operationId &&
        latest !== undefined &&
        (deletes[0] as TrueRevision).ordinal < latest.ordinal
      );
    });
    expectConverged(world);
  },
);

scenario(
  "SP-087",
  "an edit of F revived while file G occupies its path goes live at the copy path",
  (world) => {
    delayNextPush(world);
    world.deviceA.edit(F, C2);
    // B's delete commits before B saves a new, unrelated file G at the same path.
    world.deviceB.remove(F);
    world.settleUntil(responseArrived("B", "push-result"));
    world.deviceB.create(F, C3);
    world.settle();
    const edit = sentBy(world, "A", "edit")[0];
    const g = sentBy(world, "B", "create")[0];
    const gFile = (truth: TrueState): FileId | undefined =>
      g === undefined ? undefined : (revisionsOf(truth, g.operationId)[0]?.file as FileId);

    world.expect.outcome(g?.operationId ?? "O3", "committed");
    world.expect.that(
      "A pushed edit O1 of F holding C2",
      () =>
        edit !== undefined && edit.file === BASELINE_FILE && edit.contentHash === contentHash(C2),
    );
    world.expect.outcome(edit?.operationId ?? "O1", "revived");
    world.expect.that("G is unchanged at notes/a.md holding C3", (truth) => {
      const file = gFile(truth);
      return (
        file !== undefined &&
        file !== BASELINE_FILE &&
        truth.server.revisions.filter((revision) => revision.file === file).length === 1 &&
        latestOf(truth, file)?.path === F &&
        latestOf(truth, file)?.contentHash === contentHash(C3)
      );
    });
    world.expect.serverFile(F).toHold(C3);
    world.expect.that("F is live at the copy path holding C2", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest !== undefined &&
        latest.state === "live" &&
        latest.path !== F &&
        latest.contentHash === contentHash(C2)
      );
    });
    expectConverged(world);
  },
);

// T136: server-origin changes and file restore.

scenario(
  "SP-088",
  "a disk-watcher change commits a server disk revision on R1, and A's push on R1 is stale",
  (world) => {
    // A's push of its edit, based on R1, is held on the network while the watcher's change lands.
    delayNextPush(world);
    world.deviceA.edit(F, C2);
    world.server.writePlainFile(F, C3);
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
    world.settleUntil(responseArrived("A", "push-result"));
    const edit = sentBy(world, "A", "edit")[0];

    world.expect.that("a server disk revision R2 holding C3 is committed", (truth) => {
      const latest = latestOf(truth, BASELINE_FILE);
      return (
        latest !== undefined &&
        latest.origin === "server-disk" &&
        latest.contentHash === contentHash(C3) &&
        latest.ordinal === 2
      );
    });
    world.expect.that("R2's base is R1", (truth) => {
      const r2 = latestOf(truth, BASELINE_FILE);
      if (r2 === undefined) return false;
      const facts = world.run.serverStore.readOpFacts({
        vault: SCRIPTED_VAULT,
        operationId: r2.operationId,
        file: null,
        revisions: [r2.revisionId],
        paths: [],
        canonicalKeys: [],
        hashes: [],
      });
      const stored = facts.revisions.find((revision) => revision.revisionId === r2.revisionId);
      return stored?.parents.length === 1 && stored.parents[0] === BASELINE_REVISION;
    });
    world.expect.that(
      "A's later push of an edit based on R1 receives stale, naming R2",
      (truth) =>
        edit !== undefined &&
        edit.base === BASELINE_REVISION &&
        resultOf(world, "A", edit.operationId)?.outcome === "stale" &&
        resultOf(world, "A", edit.operationId)?.revision?.revision ===
          latestOf(truth, BASELINE_FILE)?.revisionId,
    );
    world.expect.outcome(edit?.operationId ?? "O1", "stale");
    expectConverged(world);
  },
);

scenario(
  "SP-089",
  "a plain file that disappears from the server's disk is no delete, and F stays live",
  (world) => {
    world.server.removePlainFile(F);
    world.serverOriginChange({ origin: "disk-watcher", vault: SCRIPTED_VAULT, path: F });
    world.settle();

    world.expect.that(
      "no delete revision is created",
      (truth) => deleteRevisions(truth).length === 0,
    );
    world.expect.journal().toHaveLength(1);
    world.expect.serverFile(F).toHold(C1);
    world.expect.that("the disappearance is recorded as a missing finding", (truth) =>
      truth.server.diskFindings.some(
        (finding) => finding.path === F && finding.category === "missing",
      ),
    );
    world.expect.deviceFile("A", F).toHold(C1);
    world.expect.deviceFile("B", F).toHold(C1);
  },
);

scenario(
  "SP-090",
  "a web UI delete passes through the same delete guard, and a hold leaves no delete revision",
  (world) => {
    world.server.holdDeletesOf(BASELINE_FILE, HOLD);
    world.serverOriginChange({
      origin: "web",
      action: "delete",
      vault: SCRIPTED_VAULT,
      path: F,
      base: BASELINE_REVISION,
    });
    world.settle();
    const asked = world.run.guardRequests();

    world.expect.that(
      "the guard was asked about the delete of F at R1, by the server",
      () =>
        asked.length === 1 &&
        asked[0]?.device === "server" &&
        asked[0].file === BASELINE_FILE &&
        asked[0].base === BASELINE_REVISION,
    );
    world.expect.that(
      "the server keeps the delete as a pending hold under the guard's hold ID",
      () => {
        const holds = world.run.serverStore.readOpFacts({
          vault: SCRIPTED_VAULT,
          operationId: asked[0]?.operationId as OperationId,
          file: null,
          revisions: [],
          paths: [],
          canonicalKeys: [],
          hashes: [],
          holdIds: [HOLD],
        }).holds;
        return (
          holds.length === 1 &&
          holds[0]?.fileId === BASELINE_FILE &&
          holds[0].operationId === asked[0]?.operationId &&
          holds[0].state === "pending"
        );
      },
    );
    world.expect.that("no delete revision exists", (truth) => deleteRevisions(truth).length === 0);
    world.expect.serverFile(F).toHold(C1);
    world.expect.journal().toHaveLength(1);
    expectConverged(world);
  },
);

scenario(
  "SP-091",
  "restoring R1 from F's timeline journals R3 holding C1, and history and epoch stay",
  (world) => {
    world.deviceB.edit(F, C2);
    world.settle();
    const before = world.truth();
    const r2 = latestOf(before, BASELINE_FILE);
    world.expect.that(
      "F's current revision is R2 holding C2",
      () => r2 !== undefined && r2.ordinal === 2 && r2.contentHash === contentHash(C2),
    );
    world.owner.decide("restore-file", BASELINE_REVISION);
    world.settle();

    world.expect.that("a new revision R3 holding C1 is journaled under E1", (truth) => {
      const r3 = latestOf(truth, BASELINE_FILE);
      return (
        r3 !== undefined &&
        r3.revisionId !== BASELINE_REVISION &&
        r3.revisionId !== r2?.revisionId &&
        r3.ordinal === 3 &&
        r3.contentHash === contentHash(C1) &&
        r3.path === F &&
        r3.state === "live" &&
        r3.epoch === BASELINE_EPOCH &&
        truth.server.journal.some((entry) => entry.seq === r3.seq)
      );
    });
    world.expect.that(
      "the entries and revisions for R1 and R2 are unchanged",
      (truth) =>
        before.server.journal.every((entry) =>
          truth.server.journal.some(
            (now) =>
              now.seq === entry.seq &&
              now.check === entry.check &&
              now.kind === entry.kind &&
              now.epoch === entry.epoch &&
              now.operationId === entry.operationId,
          ),
        ) &&
        before.server.revisions.every((revision) =>
          truth.server.revisions.some(
            (now) => JSON.stringify(now, bigintText) === JSON.stringify(revision, bigintText),
          ),
        ),
    );
    world.expect.that(
      "the epoch stays E1",
      (truth) => truth.server.currentEpoch === BASELINE_EPOCH,
    );
    world.expect.serverFile(F).toHold(C1);
    expectConverged(world);
    world.expect.deviceFile("A", F).toHold(C1);
  },
);

/** Lets `JSON.stringify` compare records that hold sequence numbers. */
function bigintText(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
