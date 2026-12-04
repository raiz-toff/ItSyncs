/**
 * `Draft.putHolder` and the life of a binding's local write order (`Binding.localOrder`,
 * data-model 3.2). The order is set only when the device establishes a file at a path another live
 * binding names, is greater than every order stored, and ends when it no longer says anything.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, OperationResult } from "@obsidockd/protocol";
import { applyTransaction, Draft } from "#src/mirror.js";
import {
  binding,
  C2,
  C9,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  text,
} from "./harness.js";

const O = fileId("A0");
const N = fileId("B0");
const P = fileId("C0");
const X = path("notes/c.md");
const Y = path("notes/a.md");

const at = (file: Binding["fileId"], where = X, over: Partial<Binding> = {}): Binding =>
  binding({ fileId: file, path: where, ...over });

function snapshotOf(bindings: readonly Binding[]) {
  const rig = new Rig();
  rig.seed(bindings);
  return rig.snapshot();
}

const orderOf = (draft: Draft, file: Binding["fileId"]) => draft.binding(file)?.localOrder;

test("a file established at a path no other binding names takes no local write order", () => {
  const draft = new Draft(snapshotOf([at(O, Y)]));
  draft.putHolder(at(N));
  assert.equal(orderOf(draft, N), undefined);
  assert.equal("localOrder" in (draft.binding(N) as Binding), false);
});

test("a file established at a path another live binding names takes the next order, above every stored one", () => {
  const draft = new Draft(snapshotOf([at(O), at(P, Y, { localOrder: 4 as never })]));
  draft.putHolder(at(N));
  assert.equal(orderOf(draft, N), 5);
  // The next one in the same step sees it, and the transaction carries both.
  draft.putHolder(at(O));
  assert.equal(orderOf(draft, O), 6);
  const stored = applyTransaction(draft.base, draft.transaction());
  assert.deepEqual(
    stored.bindings.map((b) => [b.fileId, b.localOrder]),
    [
      [O, 6],
      [P, 4],
      [N, 5],
    ],
  );
});

test("a tombstone at the path, or the file's own earlier binding, does not make the path shared", () => {
  const draft = new Draft(snapshotOf([at(O, X, { tombstone: true }), at(N)]));
  draft.putHolder(at(N, X, { baseHash: hashOf(C2) }));
  assert.equal(orderOf(draft, N), undefined);
});

test("a binding whose step is still open takes its order when the step finishes, not before", () => {
  const draft = new Draft(snapshotOf([at(O)]));
  const pending = {
    base: rev("R2"),
    baseHash: hashOf(C2),
    heldContentSeq: seq(110),
    appliedSeq: seq(110),
    path: Y,
    canonicalKey: Y.toLowerCase() as never,
  };
  draft.putHolder(at(N, X, { pending }));
  assert.equal(orderOf(draft, N), undefined);
});

test("the order ends when the binding goes to another path without being established there", () => {
  const draft = new Draft(snapshotOf([at(O), at(N, X, { localOrder: 3 as never }), at(P, Y)]));
  draft.putBinding({ ...at(N, X, { localOrder: 3 as never }), needsCurrent: true });
  assert.equal(orderOf(draft, N), 3, "kept at its own path");
  draft.putBinding(at(N, Y, { localOrder: 3 as never }));
  assert.equal(orderOf(draft, N), undefined, "another path, no step that put the file there");
  // Only stored orders are ever compared, so the next one is above those, here none.
  draft.putHolder(at(N, Y));
  assert.equal(orderOf(draft, N), 1, "established there beside the file bound at that path");
});

test("the order ends with the binding and when the device holds no content of the file", () => {
  const stamped = at(N, X, { localOrder: 3 as never });
  const draft = new Draft(snapshotOf([at(O), stamped]));
  draft.putBinding({ ...stamped, tombstone: true });
  assert.equal(orderOf(draft, N), undefined);
  draft.putBinding({ ...stamped, needsCurrent: true, lastAck: null, heldContentSeq: seq(0) });
  assert.equal(orderOf(draft, N), undefined);
});

test("an acknowledged edit of the file that holds the path leaves its order as it is", () => {
  const rig = new Rig();
  rig.seed([
    at(O),
    at(N, X, { baseHash: hashOf(C2), heldContentSeq: seq(100), localOrder: 2 as never }),
  ]);
  rig.vault.seedFile(X, text(C2));
  rig.ready();
  rig.vault.userSave(X, text(C9));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined && edit.target.kind === "file" && edit.target.file === N);
  const order = rig.bindingOf(N)?.localOrder;
  assert.ok(order !== undefined && order >= 2);
  assert.equal(edit.status, "sent");
  const committed: OperationResult = {
    operationId: edit.operationId,
    outcome: "committed",
    revision: rev("R101"),
    contentHash: hashOf(C9),
    position: pos(101),
    file: N,
    currentPath: X,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [committed], pos(101)) });
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(N)?.baseHash, hashOf(C9));
  assert.equal(rig.bindingOf(N)?.localOrder, order);
});
