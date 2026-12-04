/**
 * FR-125 with a file the user moved in (seed 950 at full length, device A; seed 30, device C): B
 * pulls file G for path Q and starts its write, then crashes. While B is down the user moves
 * another local file onto Q, and may save it there. B never takes that move in, so on restart the
 * file at Q is a new file with fresh history (FR-119), and the write finds content that is neither
 * the old nor the new: B must not record it as an edit or create and preserves it as a conflict
 * copy of G. The copy carries the user's file, never G's work, as it does for a file the user
 * saved there (`ghost-torn-user-save`): the checker accepts it and links the copy to that file.
 *
 * Still reported: the same copy when the user moved the file while B was up, when nothing of G
 * was delivered for Q before the move, when the copy names another file than the one delivered
 * for Q, and when the device wrote over the moved file before the copy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { B, C2, C3, C4, F, file, h, op, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const Q = path("notes/new.md");
const ELSEWHERE = path("notes/draft.md");
const RG = rev("RG");
const C5 = h("c5");

interface Options {
  /** Whether B is down when the user moves the file onto Q. */
  readonly down?: boolean;
  /** Whether G was delivered to B for Q before the move. */
  readonly delivered?: boolean;
  /** Whether the user saves the file again at Q after the move. */
  readonly savedThere?: boolean;
  /** The file the conflict copy names. */
  readonly of?: typeof G;
  /** Whether the device wrote G's bytes at Q after the restart, before the copy. */
  readonly written?: boolean;
}

function save(w: World, at: typeof Q, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: B,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** B restarts, and the harness judges what B never took in, as the observer does. */
function restart(w: World): void {
  w.ledger.recordDeviceRestart(B);
  w.ledger.judgeUnobserved(B);
}

function movedOverStartedWrite(options: Options = {}): World {
  const { down = true, delivered = true, savedThere = true, of = G, written = false } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  if (delivered) w.ledger.recordDelivery({ device: B, file: G, revision: RG, path: Q });
  w.ledger.recordDeviceCrash({ device: B });
  w.ledger.judgeUnobserved(B);
  if (!down) restart(w);
  save(w, ELSEWHERE, C3);
  w.ledger.recordUserMove({
    device: B,
    fromPath: ELSEWHERE,
    toPath: Q,
    leavesSyncedSet: false,
  });
  if (savedThere) save(w, Q, C4);
  if (down) restart(w);
  const carried = savedThere ? C4 : C3;
  if (written) {
    w.ledger.recordLocalWrite({ device: B, path: Q, contentHash: C5 });
    save(w, Q, carried);
  }
  w.ledger.recordVaultRead({ device: B, path: Q, contentHash: carried });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: of,
    path: null,
    base: of === G ? RG : R1,
    contentHash: carried,
  });
  return w;
}

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => `${finding.invariant} ${finding.clause}`);
}

for (const savedThere of [true, false]) {
  const then = savedThere ? "and saved there" : "and left as it was";
  test(`FR-125: a copy of a file the user moved, while down, where a pulled write had started, ${then}`, () => {
    const w = movedOverStartedWrite({ savedThere });
    assert.deepEqual(clauses(w), []);
    const hash = savedThere ? C4 : C3;
    w.commit({
      op: "OC",
      rev: "RK",
      kind: "conflict-copy",
      hash,
      file: K,
      path: path("notes/new-RK.md"),
    });
    assert.deepEqual(clauses(w), []);
    const moved = w.ledger.identity.occupant(B, Q);
    assert.equal(w.ledger.identity.linkOf(K), moved?.logical, "the copy is the user's file");
    assert.notEqual(w.ledger.identity.linkOf(K), w.ledger.identity.linkOf(G));
  });
}

test("still reported: the same copy when the user moved the file while B was up", () => {
  assert.deepEqual(clauses(movedOverStartedWrite({ down: false })), ["INV-7 G3:conflicting-link"]);
});

test("still reported: the same copy when nothing of G was delivered for that path", () => {
  assert.deepEqual(clauses(movedOverStartedWrite({ delivered: false })), [
    "INV-7 G3:conflicting-link",
  ]);
});

test("still reported: the moved file sent as a copy of another file than the one delivered there", () => {
  assert.deepEqual(clauses(movedOverStartedWrite({ of: F })), ["INV-7 G3:conflicting-link"]);
});

test("still reported: a save over bytes the device wrote at the path after the moved file", () => {
  assert.deepEqual(clauses(movedOverStartedWrite({ written: true })), [
    "INV-7 G3:conflicting-link",
  ]);
});
