/**
 * INV-11 `base-content` for a removed file the user had saved over after moving it onto a vacated
 * path (seed 4792 at 144 actions, device A; seed 3584). While the device is down, file F's path P
 * is emptied and another file B is moved onto it (decision F2), so B's version at P continues F. The
 * device starts, the user saves over the moved file, and that save never reaches the server. While
 * the device is down again the user deletes the file and saves a new one at P, which continues the
 * deleted file (decision F). The device sends the new file as an edit of F on the content it last
 * knew of F. The chain of unsent saves goes back through the move onto the vacated path, not to the
 * bytes the moved file had.
 *
 * Still reported: the same edit on a base holding other content, and one on an older base than the
 * save over the moved file when the server held that save.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, F, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const FB = file("FB");
const C5 = h("c5");

function down(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function up(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function sendEdit(w: World, name: string, revName: string, base: RevisionId, hash: typeof C4) {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(name),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: hash,
  });
  w.commit({ op: name, rev: revName, kind: "edit", hash });
  w.decide(A, name, "edit", "committed", { base, hash, revisions: [rev(revName)] });
}

/** The new file C4 saved at P is sent as an edit of F on `base`. */
function newFileAfter(base: RevisionId, extra?: (w: World) => void, beforeDelete?: typeof extra) {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, w.dev("B").device]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  extra?.(w);
  down(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  up(w);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C3,
    priorLocalHash: C3,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  beforeDelete?.(w);
  down(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C4,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  up(w);
  sendEdit(w, "OE", "RE", base, C4);
  return w;
}

function clauses(w: World): string[] {
  return checkInv11(w.state, w.ledger).map((finding) => finding.clause);
}

test("the new file is an edit of the content the device last knew of the file that left the path", () => {
  assert.deepEqual(clauses(newFileAfter(rev("R1"))), []);
});

test("near miss: that edit on a base holding other content is reported", () => {
  const w = newFileAfter(rev("R2"), (x) => x.edit("B", "OBX", "R2", C5, rev("R1"), C1));
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: when the save over the moved file reached the server, the edit derives from it", () => {
  const sent = (x: World) => sendEdit(x, "OM", "R2", rev("R1"), C2);
  assert.deepEqual(clauses(newFileAfter(rev("R2"), undefined, sent)), []);
  assert.deepEqual(clauses(newFileAfter(rev("R1"), undefined, sent)), ["base-content"]);
});
