/**
 * Rule 2a (seed 4663): a pulled entry names a path where the device holds another file with equal
 * bytes. When the device knows the server held that file there later than the entry, the bytes are
 * that file's, and the entry's file waits. Otherwise the local file is bound to the entry's file, as
 * after a crash before the binding commit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, PresentedEntry } from "@obsidockd/protocol";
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

const OLD = fileId("F2");
const HELD = fileId("F9");
const A = path("notes/a.md");

/** HELD stands at notes/a.md with C1; the device knows the server has it there as of `asOf`. */
function rig(asOf: number, over: Partial<Binding> = {}): Rig {
  const built = new Rig();
  built.seed([
    binding({
      fileId: HELD,
      path: A,
      base: rev("R9"),
      heldContentSeq: seq(asOf),
      appliedSeq: seq(asOf),
      ...over,
    }),
  ]);
  built.vault.seedFile(A, text(C1));
  built.respondTransfer = serveContents(
    new Map([
      ["R110", C1],
      ["R120", C2],
    ]),
  );
  return built;
}

function pulled(built: Rig, entries: PresentedEntry[]): void {
  built.boot();
  built.input({ kind: "response", response: page(built.counter(), entries) });
  built.answerPulls();
}

const restored = entry({ seq: 110, file: OLD, path: A, content: C1 });
const edited = entry({ seq: 120, file: OLD, path: A, content: C2 });
const deleted = entry({ seq: 130, file: OLD, path: A, content: C2, state: "deleted" });

test("rule 2a (seed 4663): equal bytes of a file the server held there later are not bound, written over or removed", () => {
  const built = rig(500);
  pulled(built, [restored, edited, deleted]);
  assert.equal(built.read(A), C1, "the held file keeps its local file");
  assert.equal(built.bindingOf(HELD)?.path, A);
  assert.equal(built.bindingOf(HELD)?.baseHash, hashOf(C1));
  assert.equal(built.snapshot().missing.length, 0, "and is not missing");
  assert.deepEqual(built.queue(), [], "nothing is sent");
  const old = built.bindingOf(OLD);
  assert.ok(old === null || old === undefined || old.tombstone === true);
});

test("rule 2a: the entry's file waits while its later entries are not known, and the held file is untouched", () => {
  const built = rig(500);
  pulled(built, [restored]);
  assert.equal(built.read(A), C1);
  assert.equal(built.bindingOf(OLD)?.needsCurrent, true);
  assert.equal(built.bindingOf(OLD)?.heldContentSeq, 0n);
  assert.deepEqual(built.queue(), []);
});

test("near miss: a holder the device knows there only from before the entry does not keep the bytes", () => {
  const built = rig(100);
  pulled(built, [restored]);
  assert.equal(built.bindingOf(OLD)?.heldContentSeq, 110n, "bound as after a crash");
  assert.equal(built.bindingOf(OLD)?.needsCurrent, false);
});

test("near miss: a holder the server refused the path does not keep the bytes", () => {
  const refused = rig(500);
  refused.store.commit({
    putBlocked: [
      {
        path: A,
        reason: "path-collision",
        fileId: HELD,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  pulled(refused, [restored]);
  assert.equal(refused.bindingOf(OLD)?.heldContentSeq, 110n);
});
