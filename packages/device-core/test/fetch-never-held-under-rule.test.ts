/**
 * FR-049 rule 5 (user-choices seeds 770 and 821): a file the device never held is bound at a path its rules
 * exclude by now, where the user's own file stands. Nothing is recorded there, so the fetch waited for
 * ever with no item. It is recorded as excluded at once, or is written where the server has it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { deviceStatus } from "#src/status.js";
import {
  binding,
  C2,
  C3,
  fileId,
  hashOf,
  path,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const Z = path("notes/z.md");
const OUT = path("todo.md");
const ELSE = path("notes/else.md");

/** F2 was never held, bound at Z; the server holds it at `at`. */
function waiting(options: {
  rules?: boolean;
  local?: boolean;
  only?: true;
  at?: VaultPath;
  was?: VaultPath;
}): Rig {
  const { rules = true, local = true, only, at = Z } = options;
  const excludedFolders = rules ? [path("notes")] : [];
  const rig = new Rig({ capabilities: { rules: { excludedFolders } } });
  rig.seed([
    binding({
      fileId: F2,
      path: Z,
      base: rev("R90"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      appliedSeq: seq(90),
      lastAck: null,
      needsCurrent: true,
      ...(only === undefined ? {} : { localPathOnly: only }),
    }),
  ]);
  if (options.was !== undefined) {
    rig.store.commit({ putExclusions: [{ fileId: F2, path: options.was, kind: "excluded" }] });
  }
  if (local) rig.vault.seedFile(Z, text(C3));
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R90"), path: at, content: C2 });
  rig.boot();
  rig.answerPulls(pos(100));
  return rig;
}

const record = (rig: Rig) => rig.snapshot().exclusions.find((e) => e.fileId === F2);

test("user-choices seed 770: it is recorded as excluded, with the revision it was told", () => {
  const rig = waiting({});
  assert.equal(rig.read(Z), C3);
  assert.deepEqual([record(rig)?.path, record(rig)?.pulled?.baseHash], [Z, hashOf(C2)]);
  assert.equal(rig.queue().length, 0);
  assert.equal(deviceStatus(rig.state).state, "synced");
});

test("user-choices seed 821: bound only where the user's file stood, it goes where the server has it", () => {
  const out = waiting({ only: true, at: OUT });
  assert.deepEqual([out.read(Z), out.read(OUT)], [C3, C2]);
  assert.equal(out.bindingOf(F2)?.path, OUT);
  const inside = waiting({ only: true, at: ELSE });
  assert.deepEqual([inside.read(Z), inside.read(ELSE)], [C3, null]);
  assert.equal(record(inside)?.path, ELSE);
  assert.equal(inside.bindingOf(F2), undefined);
});

test("when the rules include the folder again it is fetched, and the user's file is sent", () => {
  const rig = waiting({});
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C3)]],
  );
  assert.equal(rig.read(Z), C3);
});

test("near miss: at a synced path the user's file is recorded first and the file waits", () => {
  const rig = waiting({ rules: false });
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
});

test("near miss: with nothing at the path, the server's answer decides as before", () => {
  const rig = waiting({ local: false });
  assert.equal(rig.read(Z), null);
  assert.equal(record(rig)?.path, Z);
});

test("near miss: a record that it was excluded at another path holds back no fetch", () => {
  const rig = waiting({ rules: true, local: false, at: OUT, was: ELSE });
  assert.equal(rig.read(OUT), C2);
});
