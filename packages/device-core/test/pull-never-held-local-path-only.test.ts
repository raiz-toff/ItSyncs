/**
 * Decision AR (2026-11-25, seeds 191, 134, 162, 471, 982): a binding that conflict-copy adoption
 * made never held at a path the device did not get from the server for that file carries
 * `localPathOnly`. Decision B's wait ("a never-held file waits while a held file stands at its
 * path") does not apply to it: the server holds the file elsewhere, so it is fetched there. The
 * marker ends when the file's content is written or a pulled entry sets its path from the server.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedItem } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  entry,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const X1 = fileId("X1");
const NOTES_B = path("notes/b.md");
const ARCHIVE_B = path("archive/b.md");

/** X1, never held, bound at the path F2, a held file with a refused move, stands at. */
function rigWith(unheld: Partial<Parameters<typeof binding>[0]>): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: NOTES_B,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      lastAck: null,
      appliedSeq: seq(100),
      needsCurrent: true,
      ...unheld,
    }),
    binding({ fileId: F2, path: NOTES_B, heldContentSeq: seq(100), appliedSeq: seq(100) }),
  ]);
  const refused: BlockedItem = {
    path: NOTES_B,
    reason: "path-collision",
    fileId: F2,
    operationId: null,
    contentHash: null,
    targetPath: null,
  };
  rig.store.commit({ putBlocked: [refused] });
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: ARCHIVE_B,
    content: C2,
  });
  return rig;
}

const downloads = (rig: Rig) => rig.transfers.filter((t) => t.kind === "download");

test("decision AR, seed 191: a never-held file at a local-only path is fetched to its server path beside a held file with a refused move", () => {
  const rig = rigWith({ localPathOnly: true });
  rig.ready();
  assert.equal(rig.read(NOTES_B), C1, "the held file keeps its bytes");
  assert.equal(rig.bindingOf(F2)?.path, NOTES_B);
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_B, "the file goes where the server holds it");
  assert.equal(rig.read(ARCHIVE_B), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.equal(rig.bindingOf(X1)?.localPathOnly, undefined, "the marker ends with the write");
  assert.deepEqual(rig.queue(), []);
});

test("decision AR near miss: a never-held file without the marker, beside the same refused holder, still waits with no download", () => {
  const rig = rigWith({});
  rig.ready();
  assert.equal(downloads(rig).length, 0, "nothing is fetched");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(rig.read(ARCHIVE_B), null);
});

test("decision AR near miss: a binding the marker's stored form lacks (an old store) decodes and waits as unmarked", async () => {
  const rig = rigWith({});
  const stored = rig.snapshot().bindings.find((b) => b.fileId === X1);
  assert.ok(stored !== undefined && !("localPathOnly" in stored), "no field in the old shape");
  rig.ready();
  assert.equal(downloads(rig).length, 0);
  assert.equal(rig.bindingOf(X1)?.localPathOnly, undefined);
});

test("decision AR near miss: a pulled entry that sets the path from the server ends the marker, and the file waits like any other", () => {
  const rig = rigWith({ localPathOnly: true });
  rig.boot();
  // The server's entry names notes/b.md, where the refused holder stands: the path now comes from
  // the server, so the file is an ordinary never-held file waiting for that path.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "move", file: X1, content: C2, path: NOTES_B, changes: ["path"] }),
    ]),
  });
  rig.answerPulls();
  assert.equal(rig.bindingOf(X1)?.localPathOnly, undefined, "the marker ended");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(downloads(rig).length, 0, "nothing is fetched while the holder stands there");
  assert.equal(rig.read(NOTES_B), C1);
});

test("decision AR: the mark is kept by the store, and a put without it leaves the binding unmarked", () => {
  const rig = rigWith({ localPathOnly: true });
  const marked = () => rig.snapshot().bindings.find((b) => b.fileId === X1)?.localPathOnly;
  assert.equal(marked(), true, "the stored binding carries the mark");
  const { localPathOnly: _mark, ...old } = rig.snapshot().bindings.find((b) => b.fileId === X1) ?? {
    localPathOnly: undefined,
  };
  assert.ok(!("localPathOnly" in old));
  rig.store.commit({ putBindings: [old as never] });
  assert.equal(marked(), undefined, "an old-shape binding is unmarked");
});

test("decision AR, FR-049: a marked file whose server path is the path the holder stands at is downloaded once, then waits with an item", () => {
  const rig = rigWith({ localPathOnly: true });
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: NOTES_B,
    content: C2,
  });
  rig.ready();
  const first = downloads(rig).length;
  assert.equal(rig.read(NOTES_B), C1, "the holder's bytes are untouched");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.ok(
    rig.snapshot().blocked.some((b) => b.fileId === X1 && b.targetPath === NOTES_B),
    "an item names the path",
  );
  rig.answerPulls();
  rig.answerPulls();
  assert.equal(downloads(rig).length, first, "later pulls fetch nothing again");
});
