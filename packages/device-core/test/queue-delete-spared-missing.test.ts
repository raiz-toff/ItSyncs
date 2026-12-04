/**
 * A delete event that spares the file the device wrote at its path (FR-045, FR-136), while another
 * file bound there was already reported missing when the event arrived (FR-119; seed 4719).
 *
 * M is bound at a path and missing there. The user saves another file at that path and deletes it,
 * and the events wait. The device then writes W's bytes at the path, which the user moves away. The
 * check finds the path empty. The event removed neither W nor M.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId } from "@obsidockd/protocol";
import { binding, C3, entry, fileId, hashOf, page, path, Rig, rev, seq, text } from "./harness.js";

const W = fileId("W1");
const M = fileId("M1");
const C_MD = path("archive/c.md");
const Z_MD = path("notes/z.md");

type Missing = "before the event" | "after the event" | "held delete" | "no";

/** Runs the delete check at archive/c.md, with M `missing` there as given. Returns the deletes. */
function deletes(missing: Missing): unknown[] {
  const rig = new Rig();
  const at = (file: typeof W, localOrder: number) =>
    binding({
      fileId: file,
      path: C_MD,
      base: rev(`R-${file}`),
      baseHash: hashOf(C3),
      heldContentSeq: seq(5),
      appliedSeq: seq(5),
      localOrder: localOrder as never,
    });
  rig.seed([at(W, 2), at(M, 1)]);
  rig.vault.seedFile(C_MD, text(C3));
  rig.boot(); // the start pull is outstanding
  const item = {
    fileId: M,
    path: C_MD,
    holdId: missing === "held delete" ? ("HOLD" as HoldId) : null,
  };
  const note = (): void => {
    const { store } = rig.state;
    assert.ok(store !== null);
    rig.store.commit({ putMissing: [item] });
    rig.state = { ...rig.state, store: { ...store, missing: [item] } };
  };
  if (missing === "before the event" || missing === "held delete") note();
  rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, file: fileId("G2"), path: Z_MD })]),
    },
    () => true,
  );
  rig.vault.userDelete(C_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  if (missing === "after the event") note();
  rig.state = {
    ...rig.state,
    events: rig.state.events.map((e) => (e.kind === "delete" ? { ...e, spares: [W] } : e)),
  };
  rig.run();
  return rig
    .queue()
    .filter((q) => q.kind === "delete")
    .map((q) => q.target);
}

test("FR-045, FR-119: a delete that spares the written file is not the delete of a file missing before it arrived", () => {
  assert.deepEqual(deletes("before the event"), []);
});

test("FR-074: nor of a file whose delete the server holds", () => {
  assert.deepEqual(deletes("held delete"), []);
});

test("near miss: it is the delete of a file found missing only after the event arrived", () => {
  assert.deepEqual(deletes("after the event"), [{ kind: "file", file: M }]);
});

test("near miss: it is the delete of another file the device holds at the path", () => {
  assert.deepEqual(deletes("no"), [{ kind: "file", file: M }]);
});
