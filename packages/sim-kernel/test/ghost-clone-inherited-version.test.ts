/**
 * Decision AW (2026-11-26): a cloned device starts as an exact copy of its source, so a local file
 * the clone holds at the moment of the copy, with the same bytes as the source's file at that
 * path, is the source's version of the same logical file. One acknowledgement or one realization
 * on the server, for either device, discharges the duty for both (INV-7).
 *
 * Seed 256: the source's offer of a file was answered `conflict-copy` before the copy; the ledger
 * took the clone's copy of that file for a new version saved after the acknowledgement, and the
 * clone, whose store healing then destroyed, was reported for losing it. Seed 226 is the mirror:
 * the clone's own offer was acknowledged and the source was reported. Seed 436: the server had
 * moved the source's file away and another file lay at the path, so the ledger links the clone's
 * local file to that other file, and the conflict copy holding its bytes, in the source's file's
 * family, was not in its own.
 *
 * Still reported: a clone's file whose bytes differ from the source's at the copy, the clone's own
 * later save that never reaches the server, a save on the source after the copy when the clone's
 * acknowledgement is of the older bytes, two unrelated devices with equal bytes and no clone
 * record, an inherited version nobody acknowledged, and a second file seeded at the same path.
 *
 * Seed 486: only the duty is shared. Which server file the clone's local file belongs to is
 * decided as for any file already in a vault (G3), so the new server file the clone's own offer
 * starts is the clone's file's, never a second server file of the source's logical file.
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
  B,
  C1,
  C2,
  C3,
  type Draft,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const H = file("H");
const Q = path("notes/b.md");
const COPY = path("notes/b-copy.md");

interface Options {
  /** Whether D is recorded as a clone of A. Without it D is `other`, seeded on its own. */
  readonly clone?: boolean;
  readonly other?: DeviceId;
  /** The bytes the harness puts in the second device's vault at Q. */
  readonly seeded?: typeof C2;
  /** Which device's offer of C2 the server answers with a conflict copy, and when. */
  readonly offer?: "source-before" | "clone-after" | "none";
  /** A save of C3 over C2 after the copy, on this device, which it then loses. */
  readonly laterSave?: DeviceId;
  /** Another file's revision lies at Q on the server when the clone is made. */
  readonly otherFileAtPath?: boolean;
  /** The harness seeds a second file at Q on the clone. */
  readonly seededTwice?: boolean;
  /** Whether A still has C2 in its local file at Q at the end. It does unless told otherwise. */
  readonly sourceLost?: boolean;
}

function emptyDevice(device: DeviceId): Draft<TrueDevice> {
  return { device, files: [], bindings: [], items: [], queue: [], staged: [], removals: [] };
}

function offerAnsweredWithCopy(w: World, device: DeviceId, id: string): void {
  w.ledger.recordVaultRead({ device, path: Q, contentHash: C2 });
  w.ledger.recordOperationSent({
    device,
    operationId: op(id),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: id, rev: `R-${id}`, kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(device, id, "reconcile-offer", "conflict-copy", {
    hash: C2,
    revisions: [rev(`R-${id}`)],
    file: null,
    path: Q,
  });
  w.acknowledge(device, id, "conflict-copy", rev(`R-${id}`), C2);
}

/**
 * The user saves C2 at Q on A. The harness copies A onto the second device, which then holds none
 * of it: its store was destroyed and its local file is gone. A keeps C2 in its file unless told.
 */
function world(options: Options = {}): { w: World; second: DeviceId } {
  const w = new World();
  const second = options.other ?? D;
  if (second === D) w.state.devices.push(emptyDevice(D));
  const offer = options.offer ?? "source-before";
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (options.otherFileAtPath)
    w.commit({ op: "OH", rev: "RH1", kind: "create", hash: C3, file: H, path: Q });
  if (offer === "source-before") offerAnsweredWithCopy(w, A, "OA");
  if (options.clone ?? true) {
    w.ledger.recordClonedStore(second, []);
    w.ledger.recordClonedQueue(A, second, []);
  }
  w.ledger.recordSeedFile({ device: second, path: Q, contentHash: options.seeded ?? C2 });
  if (options.seededTwice) w.ledger.recordSeedFile({ device: second, path: Q, contentHash: C2 });
  if (offer === "clone-after") offerAnsweredWithCopy(w, second, "OD");
  if (options.laterSave !== undefined) {
    w.ledger.recordUserSave({
      device: options.laterSave,
      path: Q,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  }
  if (!options.sourceLost) w.dev(A).files.push({ path: Q, contentHash: C2 });
  w.state.quiescent = false;
  return { w, second };
}

const findings = (options: Options = {}) => {
  const { w } = world(options);
  return checkInv7(w.state, w.ledger);
};

describe("decision AW: a clone's inherited file is the source's version", () => {
  test("the source's acknowledgement before the copy discharges the clone's inherited copy (seed 256)", () => {
    assertClean(findings());
  });

  test("the clone's acknowledgement discharges the source's version (seed 226)", () => {
    assertClean(findings({ offer: "clone-after", sourceLost: true }));
  });

  test("at quiescence the copy is reachable on the source's file's family, whatever file lies at the path (seed 436)", () => {
    const { w } = world({ otherFileAtPath: true });
    const { identity } = w.ledger;
    assert.equal(identity.occupant(D, Q)?.logical, identity.linkOf(H));
    assert.notEqual(identity.occupant(D, Q)?.logical, identity.occupant(A, Q)?.logical);
    w.state.quiescent = true;
    assertClean(checkInv7(w.state, w.ledger).filter((f) => f.message.includes(C2)));
  });

  test("at quiescence the source's version is reachable on the file the clone's offer made", () => {
    const { w } = world({ offer: "clone-after", sourceLost: true });
    w.state.quiescent = true;
    assertClean(checkInv7(w.state, w.ledger).filter((f) => f.message.includes(C2)));
  });

  test("the inherited copy owes the source's duty and no other", () => {
    const { w } = world();
    const { identity } = w.ledger;
    const source = identity.occupant(A, Q);
    const copy = identity.occupant(D, Q);
    assert.ok(source !== null && copy !== null);
    assert.notEqual(copy.version, source.version);
    assert.equal(identity.inheritedFrom(copy.version), source.version);
    assert.equal(identity.dutyRoot(copy.version), identity.dutyRoot(source.version));
  });
});

describe("decision AW near misses: what is not the source's version stays owed", () => {
  test("an inherited version nobody acknowledged is still owed by the clone that lost it", () => {
    assertFinding(findings({ offer: "none" }), "INV-7", "unacknowledged-lost", /device D/);
  });

  test("a clone's file with other bytes than the source's at the copy is its own version", () => {
    const found = findings({ seeded: C3 });
    assertFinding(
      found,
      "INV-7",
      "unacknowledged-lost",
      /device D: unacknowledged version sha256:c3/,
    );
  });

  test("other bytes at the copy inherit no logical file and no duty", () => {
    const { w } = world({ seeded: C3 });
    const { identity } = w.ledger;
    const copy = identity.occupant(D, Q);
    const source = identity.occupant(A, Q);
    assert.ok(copy !== null && source !== null);
    assert.notEqual(copy.logical, source.logical);
    assert.notEqual(identity.dutyRoot(copy.version), identity.dutyRoot(source.version));
  });

  test("the clone's own later save that never reaches the server stays reported", () => {
    const found = findings({ laterSave: D });
    assertFinding(
      found,
      "INV-7",
      "unacknowledged-lost",
      /device D: unacknowledged version sha256:c3/,
    );
  });

  test("a source save after the copy is not discharged by the clone's acknowledgement of the older bytes", () => {
    const { w } = world({ offer: "clone-after", laterSave: A });
    const found = checkInv7(w.state, w.ledger);
    assertFinding(
      found,
      "INV-7",
      "unacknowledged-lost",
      /device A: unacknowledged version sha256:c3/,
    );
  });

  test("two unrelated devices with equal bytes and no clone record owe their versions apart", () => {
    const found = findings({ clone: false, other: B });
    assertFinding(
      found,
      "INV-7",
      "unacknowledged-lost",
      /device B: unacknowledged version sha256:c2/,
    );
  });

  test("no clone record: the other device's acknowledgement does not discharge the first", () => {
    const found = findings({ clone: false, other: B, offer: "clone-after", sourceLost: true });
    assertFinding(
      found,
      "INV-7",
      "unacknowledged-lost",
      /device A: unacknowledged version sha256:c2/,
    );
  });

  test("a second file seeded at the same path inherits nothing", () => {
    const { w } = world({ seededTwice: true });
    const { identity } = w.ledger;
    const second = identity.occupant(D, Q);
    const source = identity.occupant(A, Q);
    assert.ok(second !== null && source !== null);
    assert.notEqual(identity.dutyRoot(second.version), identity.dutyRoot(source.version));
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /device D/);
  });
});

describe("decision AW shares the duty, not the server file (seed 486)", () => {
  const COPIED = path("notes/a-copy.md");
  const MOVED = path("daily/a.md");
  const K = file("K");
  const N = file("N");

  /**
   * A's save over F became the conflict copy K, A fetched F again at its own path, and the user
   * then saved C3 in the adopted file and moved it. D is cloned from A, and D's own reconcile
   * offers the file where it lies; the server commits it as the new file N.
   */
  function adoptedOnSource(): World {
    const w = new World();
    w.state.devices.push(emptyDevice(D));
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.sendConflictCopy(A, "O3", C2, R1);
    w.commit({ op: "O3", rev: "RK1", kind: "conflict-copy", hash: C2, file: K, path: COPIED });
    w.decide(A, "O3", "conflict-copy", "conflict-copy", {
      base: R1,
      hash: C2,
      revisions: [rev("RK1")],
    });
    w.acknowledge(A, "O3", "conflict-copy", rev("RK1"), C2);
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPIED, contentHash: C2 });
    // The device fetches F again where the server has it, so F's own place on A is P.
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    w.ledger.recordUserSave({
      device: A,
      path: COPIED,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordUserMove({ device: A, fromPath: COPIED, toPath: MOVED, leavesSyncedSet: false });
    w.ledger.recordClonedStore(D, []);
    w.ledger.recordClonedQueue(A, D, []);
    w.ledger.recordSeedFile({ device: D, path: MOVED, contentHash: C3 });
    w.ledger.recordVaultRead({ device: D, path: MOVED, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: D,
      operationId: op("OD"),
      kind: "reconcile-offer",
      file: null,
      path: MOVED,
      base: null,
      contentHash: C3,
    });
    w.commit({ op: "OD", rev: "RN1", kind: "create", hash: C3, file: N, path: MOVED });
    return w;
  }

  test("the fixture keeps the source's adopted file under the original's logical file", () => {
    const { identity } = adoptedOnSource().ledger;
    const source = identity.occupant(A, MOVED);
    assert.ok(source !== null);
    assert.equal(source.logical, identity.linkOf(F));
  });

  test("the clone's offer of its copy starts a server file of its own", () => {
    const { identity } = adoptedOnSource().ledger;
    assert.deepEqual(
      identity.findings.map((finding) => finding.clause),
      [],
    );
    assert.equal(identity.explanationOf(rev("RN1")), "device-operation");
    assert.notEqual(identity.linkOf(N), identity.linkOf(F));
    assert.equal(identity.occupant(D, MOVED)?.logical, identity.linkOf(N));
  });
});
