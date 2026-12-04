/**
 * Data-model 3.6: a recorded local change names its file (`VaultIntent.fileId`) and is found by it.
 * A store written before the field existed gets it once, when it is loaded.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Binding, toSafeCount, type VaultIntent } from "@obsidockd/protocol";
import { bindingForIntent } from "#src/core.js";
import { Draft } from "#src/mirror.js";
import { oldIntents } from "#src/pull/old-intents.js";
import { awaitsCopyAt, awaitsCopyOf, leaveIntents } from "#src/queue/record.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const TODO = path("todo.md");

function pending(of: Binding, to = of.path): Binding {
  const { base, appliedSeq, heldContentSeq, canonicalKey } = of;
  const baseHash = hashOf(C2);
  return { ...of, pending: { base, baseHash, heldContentSeq, appliedSeq, path: to, canonicalKey } };
}

function intent(id: number, fields: Partial<VaultIntent>): VaultIntent {
  return {
    intentId: toSafeCount(id),
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    path: A_MD,
    toPath: null,
    contentHash: hashOf(C2),
    expectedSource: hashOf(C1),
    expectedTarget: hashOf(C1),
    ...fields,
  };
}

const { snapshot } = (() => {
  const rig = Rig.synced();
  rig.boot();
  return { snapshot: rig.snapshot() };
})();

function store(bindings: readonly Binding[], intents: readonly VaultIntent[]) {
  return { ...snapshot, bindings, intents };
}

test("3.6: of two files with pending values at one path, an intent is its own file's", () => {
  const first = pending(binding({ fileId: F1, path: A_MD }));
  const second = pending(binding({ fileId: F2, path: A_MD }));
  const own = intent(1, { fileId: F2 });
  assert.equal(bindingForIntent(store([first, second], [own]), own)?.fileId, F2);
  // Near misses: the file moved away, its pending values ended, or the step is no file's.
  const moved = { ...second, path: TODO };
  assert.equal(bindingForIntent(store([first, moved], [own]), own), null);
  assert.equal(bindingForIntent(store([first, { ...second, pending: null }], [own]), own), null);
  assert.equal(bindingForIntent(store([first], [own]), intent(1, { fileId: null })), null);
});

test("FR-144: taking a file out of its intents leaves another file's intent at the same path", () => {
  const own = pending(binding({ fileId: F1, path: A_MD }));
  const other = pending(binding({ fileId: F2, path: A_MD }));
  const draft = new Draft(
    store([own, other], [intent(1, { fileId: F1 }), intent(2, { fileId: F2 })]),
  );
  leaveIntents(draft, F1);
  assert.deepEqual(
    draft.intents().map((i) => i.fileId),
    [F2],
  );
});

test("FR-125: a waiting write is its file's, and another file with the same bytes does not end it", () => {
  const waiting = intent(1, { fileId: F1, awaitingCopy: true });
  const own = pending(binding({ fileId: F1, path: A_MD }));
  const twin = { ...pending(binding({ fileId: F2, path: A_MD })), path: TODO };
  assert.equal(awaitsCopyOf(waiting, own), true);
  assert.equal(awaitsCopyOf(waiting, twin), false);
  assert.equal(awaitsCopyAt(store([own, twin], [waiting]), A_MD), true);
  // Near miss: the file itself moved away.
  assert.equal(awaitsCopyAt(store([{ ...own, path: TODO }], [waiting]), A_MD), false);
});

test("3.6: a store written before the field existed gets each intent's file once", () => {
  const a = pending(binding({ fileId: F1, path: A_MD }));
  const b = { ...binding({ fileId: F2, path: B_MD, baseHash: hashOf(C2) }), needsCurrent: true };
  const group = intent(4, { action: "group-move", steps: [] });
  const tx = oldIntents(
    store([a, b], [intent(1, {}), intent(2, { path: B_MD }), intent(3, { path: TODO }), group]),
  );
  assert.deepEqual(
    tx?.putIntents?.map((i) => i.fileId),
    [F1, F2, null, null],
  );
  // Near miss: a store whose intents name their files is left as it is.
  assert.equal(
    oldIntents(store([a], [intent(1, { fileId: F1 }), intent(2, { fileId: null })])),
    null,
  );
});

test("FR-125: an old waiting write whose file was moved away is found by what the file carries, else it ends", () => {
  const waiting = intent(1, { awaitingCopy: true });
  const moved = { ...pending(binding({ fileId: F1, path: A_MD })), path: TODO };
  const found = oldIntents(store([moved], [waiting]));
  assert.deepEqual(
    found?.putIntents?.map((i) => i.fileId),
    [F1],
  );
  // Stuck in the shape of seeds 3979 and 5899: the copy was acknowledged and nothing names the file.
  const stuck = oldIntents(store([{ ...moved, pending: null }], [waiting]));
  assert.deepEqual(stuck, { removeIntents: [waiting.intentId] });
});

/** F1's write of C2 over C1 tears, and the store it leaves is one written before the field existed. */
function oldStoreWithTornWrite(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(() =>
    rig.input({
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, kind: "edit", file: F1, path: A_MD, content: C2 }),
      ]),
    }),
  );
  rig.crash();
  const { intents } = rig.snapshot();
  assert.deepEqual(
    intents.map((i) => i.fileId),
    [F1],
    "a write names its file",
  );
  rig.store.commit({ putIntents: intents.map(({ fileId, ...old }) => old) });
  return rig;
}

test("FR-125: a torn write of an old store is resumed as its file's", () => {
  const rig = oldStoreWithTornWrite();
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  const [waiting] = rig.snapshot().intents;
  assert.equal(waiting?.awaitingCopy, true);
  assert.equal(waiting?.fileId, F1);
  assert.deepEqual(rig.queue()[0]?.target, { kind: "file", file: F1 }, "the copy is its file's");
});

test("FR-125: what stands at the path of an old store's stuck write is recorded after the restart", () => {
  const rig = oldStoreWithTornWrite();
  const [torn] = rig.snapshot().intents;
  const bound = rig.bindingOf(F1) as Binding;
  // The copy was acknowledged while the file was elsewhere, so the wait never ended.
  rig.store.commit({
    putIntents: [{ ...(torn as VaultIntent), awaitingCopy: true }],
    putBindings: [{ ...bound, pending: null, path: B_MD, canonicalKey: "notes/b.md" as never }],
  });
  rig.vault.userSave(B_MD, text(C1));
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  assert.deepEqual(rig.snapshot().intents, []);
  assert.ok(
    rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C9)),
    "the user's file at the path is recorded",
  );
});
