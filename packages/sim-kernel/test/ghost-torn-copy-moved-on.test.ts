/**
 * Decision AT, extended (2026-11-25; seed 950 at full length, device A). As in
 * `ghost-torn-copy-moved-away.test.ts`: B's torn-write conflict copy of G carried the user's own
 * new file, and after the copy was sent the user moved that local file from Q to T. B durably
 * queues a create for the file at T. Before B sends it, the user moves the file again, from T to
 * U. The create goes out at T, where the file lay when B queued it, and is judged there; the
 * user's later move follows to the new server file as under decisions AD and AL, so B's move of
 * the new file to U traces to it.
 *
 * A later move B never took in, or one out of the synced set, is not followed to the new file;
 * the create itself is still judged where B queued it. Still reported: the same create when the
 * file had already left T before B queued it, a create queued at T but sent at another path, and
 * a create queued with other bytes than the file held.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { B, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const N = file("N");
const Q = path("notes/new.md");
const T = path("notes/moved.md");
const U = path("notes/moved-on.md");
const ELSEWHERE = path("notes/elsewhere.md");
const COPY = path("notes/new-RK.md");
const RG = rev("RG");

interface Options {
  /** When the user moves the file on from T to U, relative to B queuing the create at T. */
  readonly on?: "after-queued" | "before-queued";
  /** B is down for the later move and never takes it in. */
  readonly unobserved?: boolean;
  /** The later move takes the file out of the synced set. */
  readonly leaves?: boolean;
  /** Where the create is sent and committed, when not where it was queued. */
  readonly sentAt?: VaultPath;
  /** The bytes the create is queued and sent with, when not the file's. */
  readonly queuedHash?: ContentHash;
}

function movedOn(options: Options = {}): World {
  const { on = "after-queued", unobserved = false, leaves = false } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  w.ledger.recordUserSave({
    device: B,
    path: Q,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordDeviceRestart(B);
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG,
    contentHash: C3,
  });
  w.ledger.recordUserMove({ device: B, fromPath: Q, toPath: T, leavesSyncedSet: false });
  w.commit({ op: "OC", rev: "RK", kind: "conflict-copy", hash: C3, file: K, path: COPY });
  w.decide(B, "OC", "conflict-copy", "conflict-copy", {
    base: RG,
    hash: C3,
    revisions: [rev("RK")],
  });
  w.acknowledge(B, "OC", "conflict-copy", rev("RK"), C3);
  w.ledger.recordDelivery({ device: B, file: K, revision: rev("RK"), path: COPY });
  w.ledger.recordLocalWrite({ device: B, path: COPY, contentHash: C3 });
  w.ledger.recordVaultRead({ device: B, path: T, contentHash: C3 });
  const moveOn = (): void => {
    if (unobserved) {
      w.ledger.recordDeviceCrash({ device: B });
      w.ledger.judgeUnobserved(B);
    }
    w.ledger.recordUserMove({ device: B, fromPath: T, toPath: U, leavesSyncedSet: leaves });
    if (unobserved) {
      w.ledger.recordDeviceRestart(B);
      w.ledger.judgeUnobserved(B);
    }
  };
  if (on === "before-queued") moveOn();
  const hash = options.queuedHash ?? C3;
  const sentAt = options.sentAt ?? T;
  w.ledger.recordEditRecorded({
    device: B,
    operationId: op("ON"),
    contentHash: hash,
    target: { path: T },
  });
  if (on === "after-queued") moveOn();
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("ON"),
    kind: "create",
    file: null,
    path: sentAt,
    base: null,
    contentHash: hash,
  });
  w.commit({ op: "ON", rev: "RN", kind: "create", hash, file: N, path: sentAt });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const explained = (w: World, revision = "RN") =>
  w.ledger.identity.explanationOf(rev(revision)) !== null;

describe("decision AT: the user moved the file on between the queuing of its create and the send", () => {
  test("the create is judged where the file lay when the device queued it", () => {
    const w = movedOn();
    assert.deepEqual(clauses(w), []);
    assert.ok(explained(w));
    const copied = w.ledger.identity.linkOf(K);
    assert.ok(copied !== null && w.ledger.identity.familyOf(copied).has(N));
  });

  test("the user's later move follows to the new server file", () => {
    const w = movedOn();
    assert.equal(w.ledger.identity.occupant(B, U)?.logical, w.ledger.identity.linkOf(N));
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("OM"),
      kind: "move",
      file: N,
      path: U,
      base: rev("RN"),
      contentHash: null,
    });
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: the file had already left the path when the device queued the create there", () => {
    const w = movedOn({ on: "before-queued" });
    assert.ok(clauses(w).includes("G4:no-provenance"));
    assert.equal(explained(w), false);
  });

  test("a later move the device never took in is not followed to the new server file", () => {
    const w = movedOn({ unobserved: true });
    assert.ok(explained(w), "the create is judged where the device queued it");
    assert.notEqual(w.ledger.identity.occupant(B, U)?.logical, w.ledger.identity.linkOf(N));
  });

  test("a later move out of the synced set is not followed to the new server file", () => {
    const w = movedOn({ leaves: true });
    assert.ok(explained(w), "the create is judged where the device queued it");
    assert.notEqual(w.ledger.identity.occupant(B, U)?.logical, w.ledger.identity.linkOf(N));
  });

  test("still reported: a create queued where the file lay but sent at another path", () => {
    const w = movedOn({ sentAt: ELSEWHERE });
    assert.ok(clauses(w).includes("G4:no-provenance"));
    assert.equal(explained(w), false);
  });

  test("still reported: a create the device queued with other bytes than the file held", () => {
    const w = movedOn({ queuedHash: C2 });
    assert.equal(explained(w), false);
  });
});
