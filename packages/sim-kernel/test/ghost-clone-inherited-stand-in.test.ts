/**
 * Decision AW (seed 976): a cloned device's inherited file is the source's version, also when the
 * version the source held at the copy is a stand-in, not a save. A user move the source never took
 * in, judged while its cold-start reconcile is open, leaves a new version of the same bytes at the
 * new path that replaces the user's save (`unobservedMove`); it owes that save's duty. The clone's
 * seeded file at that path is inherited from the stand-in, and the source's acknowledgement of the
 * save before the copy discharges the clone's copy. The link is the duty root (`dutyRoot`), the
 * source's own save at that root, never a comparison of bytes.
 *
 * Still reported: an inherited copy whose duty root is a later save nobody acknowledged, an
 * acknowledgement that predates the source's own save at the root, and an acknowledged save of the
 * same bytes held only in an unrelated file.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import type { TrueDevice } from "#src/invariants/types.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  type Draft,
  file,
  op,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const Z = file("Z");
const Q = path("notes/b.md");
const MOVED = path("notes/a.md");
const OTHER = path("notes/c.md");

type Shape =
  /** 976: the save at Q is acknowledged, then moved unobserved and copied. */
  | "acknowledged"
  /** C1 at Q is acknowledged; a later save of C2 over it, the copy's root, is not. */
  | "later-root"
  /**
   * C2 at Q is acknowledged, then C3 is saved and acknowledged over it, then C2 is saved again: the
   * copy's root is that last save, after the only acknowledgement of C2.
   */
  | "ack-before-root"
  /** C2 is saved and acknowledged only in an unrelated file; the save at Q is never sent. */
  | "unrelated-file";

function emptyDevice(device: DeviceId): Draft<TrueDevice> {
  return { device, files: [], bindings: [], items: [], queue: [], staged: [], removals: [] };
}

function save(w: World, at: typeof Q, hash: typeof C2, prior: typeof C2 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

/**
 * A reads the file at `at` and sends it as a create of a new server file `f`, or, with `base`, as
 * an edit of G over that revision; the server commits and acknowledges it.
 */
function sendAcknowledged(
  w: World,
  at: typeof Q,
  hash: typeof C2,
  id: string,
  f = G,
  base: string | null = null,
): void {
  const kind = base === null ? "create" : "edit";
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: base === null ? { path: at } : { file: f },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind,
    file: base === null ? null : f,
    path: at,
    base: base === null ? null : rev(base),
    contentHash: hash,
  });
  w.commit({ op: id, rev: `R-${id}`, kind, hash, file: f, path: at });
  w.decide(A, id, kind, "committed", {
    base: base === null ? null : rev(base),
    file: f,
    path: at,
    hash,
    revisions: [rev(`R-${id}`)],
  });
  w.acknowledge(A, id, "committed", rev(`R-${id}`), hash);
}

/**
 * A's cold-start reconcile begins; the user moves the file at Q to MOVED, which A never takes in
 * (judged at a crash); the harness copies A onto D while that reconcile is still open, and D's
 * seeded file at MOVED holds C2. D's store and file are then gone. The server's copy of every
 * acknowledged revision is gone too, so only an acknowledgement can discharge the duty.
 */
function world(shape: Shape): World {
  const w = new World();
  w.state.devices.push(emptyDevice(D));
  if (shape === "acknowledged") {
    save(w, Q, C2, null);
    sendAcknowledged(w, Q, C2, "OA");
  } else if (shape === "later-root") {
    save(w, Q, C1, null);
    sendAcknowledged(w, Q, C1, "OA");
    save(w, Q, C2, C1);
  } else if (shape === "ack-before-root") {
    save(w, Q, C2, null);
    sendAcknowledged(w, Q, C2, "OA");
    save(w, Q, C3, C2);
    sendAcknowledged(w, Q, C3, "OB", G, "R-OA");
    save(w, Q, C2, C3);
  } else {
    save(w, OTHER, C2, null);
    sendAcknowledged(w, OTHER, C2, "OZ", Z);
    save(w, Q, C2, null);
  }
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: MOVED, leavesSyncedSet: false });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, []);
  w.ledger.recordSeedFile({ device: D, path: MOVED, contentHash: C2 });
  // A keeps C2 at MOVED; the server holds nothing.
  w.dev(A).files.push({ path: MOVED, contentHash: C2 });
  w.state.server.revisions = [];
  w.state.quiescent = false;
  return w;
}

const findingsOf = (shape: Shape) => {
  const w = world(shape);
  return checkInv7(w.state, w.ledger).filter((f) => f.message.includes("device D"));
};

describe("decision AW: a clone's copy of a stand-in is the source's save at its duty root (seed 976)", () => {
  test("the source held a stand-in, not a save, at the copy", () => {
    const w = world("acknowledged");
    const { identity } = w.ledger;
    const copy = identity.occupant(D, MOVED);
    assert.ok(copy !== null);
    const from = identity.inheritedFrom(copy.version);
    assert.ok(from !== null);
    assert.equal(
      w.ledger.log.saves.some((s) => s.version === from),
      false,
    );
    const root = w.ledger.log.saves.find((s) => s.version === identity.dutyRoot(from));
    assert.equal(root?.device, A);
    assert.equal(root?.path, Q);
  });

  test("the source's acknowledgement of its save before the copy discharges the clone's copy", () => {
    assertClean(findingsOf("acknowledged"));
  });
});

describe("decision AW near misses: a stand-in links only through its own duty root", () => {
  test("a copy whose duty root is a later save nobody acknowledged stays owed", () => {
    assertFinding(
      findingsOf("later-root"),
      "INV-7",
      "unacknowledged-lost",
      /device D: unacknowledged version sha256:c2/,
    );
  });

  test("an acknowledgement that predates the source's own save at the root does not discharge it", () => {
    assertFinding(
      findingsOf("ack-before-root"),
      "INV-7",
      "unacknowledged-lost",
      /device D: unacknowledged version sha256:c2/,
    );
  });

  test("the same bytes acknowledged only in an unrelated file do not discharge it", () => {
    assertFinding(
      findingsOf("unrelated-file"),
      "INV-7",
      "unacknowledged-lost",
      /device D: unacknowledged version sha256:c2/,
    );
  });
});
