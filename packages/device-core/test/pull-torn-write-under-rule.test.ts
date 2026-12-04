/**
 * FR-045 with FR-125 (user-choices seed 1400): the device crashed in a write at notes/a.md. Before it restarted the
 * user excluded notes/ and saved there. The resumed write found bytes matching neither side, staged them as
 * a conflict copy and sent them: content the user saved in a folder they had excluded.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  C1,
  C2,
  C9,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

/** A write of C2 over C1 at notes/a.md tears; then `excluded` is excluded and `saved` is saved there. */
function resumed(excluded: string, saved: string | null): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]), {
    revision: rev("R101"),
    path: A_MD,
    content: C2,
  });
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  if (saved !== null) rig.vault.seedFile(A_MD, text(saved));
  rig.capabilities.setRules({ excludedFolders: [path(excluded)] });
  rig.boot();
  rig.deliverEvents();
  rig.answerPulls(pos(101));
  return rig;
}

const sent = (rig: Rig): string[] => rig.queue().map((q) => `${q.kind} ${q.contentHash}`);

test("user-choices seed 1400: what the user saved in the excluded folder is not sent, and stays", () => {
  const rig = resumed("notes", C9);
  assert.deepEqual([sent(rig), rig.snapshot().intents], [[], []]);
  assert.equal(rig.read(A_MD), C9);
});

test("once the rules include the folder it is the user's own new file, and the server's file is fetched", () => {
  const rig = resumed("notes", C9);
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.answerPulls(pos(101));
  assert.deepEqual(sent(rig), [`create ${hashOf(C9)}`]);
  assert.equal(rig.read(A_MD), C9, "nothing is written over it");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

test("near miss: with another folder excluded the bytes found are preserved as a conflict copy", () => {
  assert.deepEqual(sent(resumed("archive", C9)), [`conflict-copy ${hashOf(C9)}`]);
});

test("near miss: a write that had not changed the file, or had landed, is finished or left", () => {
  for (const found of [C1, C2]) assert.deepEqual(sent(resumed("notes", found)), []);
});
