/**
 * FR-125 with a user's save (SP-331, seed 414 at 57 actions, device B): B pulls file G for path Q
 * and starts its write, then crashes before any byte lands. While B is down the user saves a new
 * file at Q. On restart the write finds content that is neither the old nor the new, so B must
 * not record it as an edit or create and preserves it as a conflict copy of G. The copy carries
 * the user's new file, never G's work: the checker accepts it and links the copy to the user's file.
 *
 * Still reported: the same copy when the save was made while B was up, when nothing of G was
 * delivered for Q before the save, and when the bytes are another file's.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { B, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const Q = path("notes/new.md");
const RG = rev("RG");

interface Options {
  /** Whether B is down when the user saves. */
  readonly down?: boolean;
  /** Whether G was delivered to B for Q before the save. */
  readonly delivered?: boolean;
  /** Where the user saves. */
  readonly at?: typeof Q;
}

function savedOverStartedWrite(options: Options = {}): World {
  const { down = true, delivered = true, at = Q } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  if (delivered) w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  if (!down) w.ledger.recordDeviceRestart(B);
  w.ledger.recordUserSave({
    device: B,
    path: at,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (down) w.ledger.recordDeviceRestart(B);
  w.ledger.recordVaultRead({ device: B, path: at, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: RG,
    contentHash: C3,
  });
  return w;
}

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => `${finding.invariant} ${finding.clause}`);
}

test("FR-125: a copy of a new file the user saved, while down, where a pulled write had started", () => {
  const w = savedOverStartedWrite();
  assert.deepEqual(clauses(w), []);
  w.commit({
    op: "OC",
    rev: "RK",
    kind: "conflict-copy",
    hash: C3,
    file: K,
    path: path("notes/new-RK.md"),
  });
  const saved = w.ledger.identity.occupant(B, Q);
  assert.equal(w.ledger.identity.linkOf(K), saved?.logical, "the copy is the user's file");
  assert.notEqual(w.ledger.identity.linkOf(K), w.ledger.identity.linkOf(G));
});

test("still reported: the same copy when the user saved while B was up", () => {
  assert.deepEqual(clauses(savedOverStartedWrite({ down: false })), ["INV-7 G3:conflicting-link"]);
});

test("still reported: the same copy when nothing of G was delivered for that path", () => {
  assert.deepEqual(clauses(savedOverStartedWrite({ delivered: false })), [
    "INV-7 G3:conflicting-link",
  ]);
});

test("still reported: a copy of G carrying a file the user saved at another path", () => {
  const w = savedOverStartedWrite({ at: path("notes/other.md") });
  assert.deepEqual(clauses(w), ["INV-7 G3:conflicting-link"]);
  void C4;
});
