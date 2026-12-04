/**
 * FR-119, decision AA (user-choices seed 1160): F is missing on this device and the server moved it to notes/b.md,
 * so its binding and item followed there. F never stood there on this device. The user creates notes/b.md, and
 * the device is restarted before it records that: the scan took the user's new file for F returning, sent its
 * content as an edit of F and its deletion as F's delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, B_MD, C1, C2, entry, F1, hashOf, page, pos, Rig, text } from "./harness.js";

/** F is missing at notes/a.md; `moved` says the server then moved it to notes/b.md. The device is down. */
function missing(moved: boolean): Rig {
  const rig = Rig.synced();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  const entries = moved
    ? [
        entry({
          seq: 101,
          kind: "move",
          revision: "R101",
          content: C1,
          path: B_MD,
          changes: ["path"],
        }),
      ]
    : [];
  const end = moved ? pos(101) : pos(100);
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: pos(100), end, head: end }),
  });
  rig.answerPulls(end);
  assert.equal(rig.snapshot().missing[0]?.path, moved ? B_MD : A_MD);
  rig.crash();
  return rig;
}

function found(rig: Rig, at: typeof A_MD, content: string): string[] {
  rig.vault.seedFile(at, text(content));
  rig.boot();
  rig.answerPulls(pos(101));
  return rig.queue().map((q) => `${q.kind} ${q.contentHash}`);
}

test("user-choices seed 1160: a file found where the missing file only followed the server is the user's new one", () => {
  const rig = missing(true);
  assert.deepEqual(found(rig, B_MD, C2), [`create ${hashOf(C2)}`]);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: B_MD, holdId: null }]);
});

test("its deletion is no delete of the missing file", () => {
  const rig = missing(true);
  found(rig, B_MD, C2);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  const deletes = rig.queue().filter((q) => q.kind === "delete" && q.target.kind === "file");
  assert.deepEqual(deletes, []);
});

test("near miss: the content the server has there is the file there", () => {
  const rig = missing(true);
  assert.deepEqual(found(rig, B_MD, C1), []);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.snapshot().state.followedMissing, undefined, "the mark ends with the item");
});

test("near miss: a file found where the missing file stood is that file returning (decision F2)", () => {
  const rig = missing(false);
  assert.deepEqual(found(rig, A_MD, C2), [`edit ${hashOf(C2)}`]);
  assert.deepEqual(rig.snapshot().missing, []);
});
