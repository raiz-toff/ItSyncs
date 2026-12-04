/**
 * FR-125 with rule 2a: a fetch writes a file with no local copy to a new path, so its intent expects
 * nothing at the file's old path and writes only at the new one. The device crashes once the write is
 * recorded as started, and while it is down the user saves a file at the old path. The write put no
 * bytes there, so that file is the user's own and no torn write: it is never copied as the server's
 * file and never removed when the write is finished. Beside a file never held it is a new file, and
 * at a missing file's path the startup scan takes it for that file returning (decision F2).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  C9,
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

const X1 = fileId("X1");
const OLD = path("inbox.md");
const NEW = path("notes/c.md");

const NEVER_HELD: Partial<Binding> = { heldContentSeq: seq(0), lastAck: null };
const MISSING: Partial<Binding> = { heldContentSeq: seq(80) };

/**
 * X1 is bound at inbox.md with no local file, and the server holds it at notes/c.md. Runs to the
 * write, crashes before it is applied, and restarts after `whileDown`.
 */
function crashedBeforeWrite(fields: Partial<Binding>, whileDown: (rig: Rig) => void): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: OLD,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      needsCurrent: true,
      ...fields,
    }),
  ]);
  if (fields === MISSING) {
    rig.store.commit({ putMissing: [{ fileId: X1, path: OLD, holdId: null }] });
  }
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: NEW,
    content: C1,
  });
  const atWrite = (e: { readonly kind: string }): boolean => e.kind === "vault-apply";
  rig.boot(atWrite);
  if (rig.open === null) {
    rig.input({ kind: "response", response: page(rig.counter(), []) }, atWrite);
  }
  assert.equal(rig.open?.kind, "vault-apply", "the write is started");
  rig.crash();
  whileDown(rig);
  rig.boot();
  rig.answerPulls();
  rig.deliverEvents();
  return rig;
}

// A file put at a missing file's path while the device was down is that file returning (decision F2).
for (const [name, fields, recorded] of [
  ["a file never held", NEVER_HELD, ["create", "path"]],
  ["a missing file", MISSING, ["edit", "file"]],
] as const) {
  test(`FR-125: the user's file at the old path is no torn write of ${name}`, () => {
    const rig = crashedBeforeWrite(fields, (r) => r.vault.userSave(OLD, text(C9)));
    assert.deepEqual(
      rig.queue().filter((q) => q.kind === "conflict-copy"),
      [],
      "no conflict copy of the server's file",
    );
    assert.equal(rig.read(OLD), C9, "the user's file stays");
    assert.deepEqual(
      rig.snapshot().intents.filter((i) => i.awaitingCopy),
      [],
      "and no write waits to remove it",
    );
    assert.deepEqual(
      rig
        .queue()
        .filter((q) => q.contentHash === hashOf(C9))
        .map((q) => [q.kind, q.target.kind]),
      [recorded],
    );
    assert.equal(rig.bindingOf(X1)?.needsCurrent, true, "the server's file is fetched again");
  });

  test(`near miss: with nothing at either path the write of ${name} is finished at the new one`, () => {
    const rig = crashedBeforeWrite(fields, () => {});
    assert.equal(rig.read(NEW), C1);
    assert.equal(rig.read(OLD), null);
    assert.deepEqual(rig.snapshot().intents, []);
  });

  test(`near miss: a user's file at the new path is kept and recorded, as for ${name}`, () => {
    const rig = crashedBeforeWrite(fields, (r) => r.vault.userSave(NEW, text(C9)));
    assert.equal(rig.read(NEW), C9);
    assert.deepEqual(
      rig.queue().map((q) => [q.kind, q.contentHash]),
      [["create", hashOf(C9)]],
    );
  });
}
