/** The intent lifecycle (T101: FR-050, FR-052, FR-144), with crash and replay tests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C9,
  entry,
  F1,
  hashOf,
  page,
  pos,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

const CASES: readonly (readonly [string, PresentedEntry])[] = [
  ["write", entry({ seq: 101, content: C2 })],
  ["move", entry({ seq: 101, content: C1, path: B_MD, changes: ["path"] })],
  [
    "write to a new path",
    entry({ seq: 101, content: C2, path: B_MD, changes: ["content", "path"] }),
  ],
  ["remove", entry({ seq: 101, state: "deleted" })],
];

function pulling(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  return rig;
}

/** Applies the page fully and returns the vault files and F's binding. */
function finalState(rig: Rig) {
  const b = rig.bindingOf(F1);
  return {
    a: rig.read(A_MD),
    b: rig.read(B_MD),
    binding:
      b === undefined
        ? null
        : {
            path: b.path,
            base: b.base,
            baseHash: b.baseHash,
            tombstone: b.tombstone === true,
            pending: b.pending,
          },
    intents: rig.snapshot().intents,
    queue: rig.queue(),
    cursor: rig.snapshot().state.cursor?.seq,
  };
}

function uncrashed(item: PresentedEntry) {
  const rig = pulling();
  rig.input({ kind: "response", response: page(rig.counter(), [item]) });
  rig.deliverEvents();
  return finalState(rig);
}

test("FR-052: an intent is committed with pending values while base and baseHash stay unchanged", () => {
  for (const [name, item] of CASES) {
    const rig = pulling();
    rig.input({ kind: "response", response: page(rig.counter(), [item]) }, isKind("vault-apply"));
    const commits = rig.emitted.filter(isKind("device-commit"));
    const record = commits.find(
      (c) => c.kind === "device-commit" && (c.transaction.putIntents?.length ?? 0) > 0,
    );
    assert.ok(record?.kind === "device-commit", name);
    const intent = record.transaction.putIntents?.[0];
    assert.equal(intent?.started, false, `${name}: the record commit does not start the intent`);
    const b = record.transaction.putBindings?.[0];
    assert.deepEqual(b?.base, rev("R1"), name);
    assert.equal(b?.baseHash, hashOf(C1), name);
    assert.ok(b?.pending !== null && b?.pending !== undefined, name);
    // `started` is durable before the first write.
    const startCommit = commits.at(-1);
    assert.ok(startCommit?.kind === "device-commit");
    assert.equal(startCommit.transaction.putIntents?.[0]?.started, true, name);
    assert.equal(rig.open?.kind, "vault-apply");
    assert.equal(rig.open.kind === "vault-apply" && rig.open.intent.started, true);
  }
});

test("FR-052: once applied, the pending values move into the binding and the intent goes, in one commit", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  const finish = rig.emitted
    .filter(isKind("device-commit"))
    .find((c) => c.kind === "device-commit" && (c.transaction.removeIntents?.length ?? 0) > 0);
  assert.ok(finish?.kind === "device-commit");
  const b = finish.transaction.putBindings?.[0];
  assert.deepEqual(b?.base, rev("R101"));
  assert.equal(b?.baseHash, hashOf(C2));
  assert.equal(b?.appliedSeq, 101n);
  assert.equal(b?.pending, null);
});

test("crash and replay: a crash at every boundary of every intent kind ends as an uncrashed run", () => {
  for (const [name, item] of CASES) {
    const expected = uncrashed(item);
    // Count the effects an uncrashed run emits after the page arrives.
    const probe = pulling();
    const before = probe.emitted.length;
    probe.input({ kind: "response", response: page(probe.counter(), [item]) });
    const total = probe.emitted.length - before;
    for (let k = 0; k < total; k++) {
      const rig = pulling();
      let seen = 0;
      rig.input({ kind: "response", response: page(rig.counter(), [item]) }, () => seen++ === k);
      rig.crash();
      rig.boot();
      rig.deliverEvents();
      if (rig.state.awaiting?.kind === "pull") {
        rig.input({ kind: "response", response: page(rig.counter(), [item]) });
      }
      rig.deliverEvents();
      assert.deepEqual(finalState(rig), expected, `${name}, crash before effect ${k}`);
    }
  }
});

test("crash and replay: a crash inside the local write resumes from the intent", () => {
  const expected = uncrashed(entry({ seq: 101, content: C2 }));
  for (let writes = 0; writes < 6; writes++) {
    const rig = pulling();
    rig.vault.crashInsideNextIntent(writes);
    let crashed = false;
    try {
      rig.input({
        kind: "response",
        response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
      });
    } catch (error) {
      crashed = (error as Error).name === "SimulatedVaultCrash";
    }
    if (!crashed) continue;
    rig.crash();
    rig.boot();
    if (rig.state.awaiting?.kind === "pull") {
      rig.input({
        kind: "response",
        response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
      });
    }
    rig.deliverEvents();
    assert.deepEqual(finalState(rig), expected, `crash after ${writes} writes`);
  }
});

test("FR-125: a resumed write that finds torn bytes records nothing and overwrites nothing", () => {
  const rig = pulling();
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
  const torn = rig.read(A_MD);
  assert.ok(torn !== C1 && torn !== C2);
  rig.boot();
  rig.deliverEvents();
  assert.equal(rig.read(A_MD), torn, "the torn bytes stay at the path");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["conflict-copy", hashOf(torn as string)]],
    "they are never recorded as an edit or create, only preserved as a conflict copy (T200)",
  );
  const [intent] = rig.snapshot().intents;
  assert.equal(intent?.awaitingCopy, true);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C1), "the binding still names the old content");
});

test("FR-052: applying an intent twice has the result of applying it once", () => {
  const rig = pulling();
  let applied = false;
  rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, content: C2 })]) },
    (effect) => {
      if (effect.kind === "vault-apply") applied = true;
      return applied && effect.kind === "device-commit";
    },
  );
  // Stop before the finishing commit, then re-apply the same intent.
  const intent = rig.snapshot().intents[0];
  assert.ok(intent?.started === true);
  assert.deepEqual(rig.vault.applyIntent(intent), { kind: "already-applied" });
  rig.run();
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.snapshot().intents, []);
});

test("SP-353: a save between the compare and the removal keeps the file and records it as an edit", () => {
  const rig = pulling();
  rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })]) },
    isKind("vault-apply"),
  );
  rig.vault.userSave(A_MD, text(C9));
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(A_MD), C9);
  const b = rig.bindingOf(F1);
  assert.equal(b?.tombstone, undefined);
  assert.deepEqual(b?.base, rev("R1"), "the base is unchanged, so the edit revives the file");
  assert.equal(b?.needsCurrent, true);
  const [edit] = rig.queue();
  assert.equal(edit?.kind, "edit");
  assert.equal(edit?.contentHash, hashOf(C9));
  assert.deepEqual(edit?.base, rev("R1"));
  assert.equal(
    rig.snapshot().state.cursor?.seq,
    101n,
    "the entry is deferred, so the cursor passes it",
  );
});

test("SP-353: a delete entry over unchanged content removes the file and leaves a tombstone", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })], {
      end: pos(100),
      head: pos(101),
      more: true,
    }),
  });
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 101n);
});

test("an I/O failure keeps the intent for the retry timer, and a delete event at its path waits for it", () => {
  const rig = pulling();
  rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, content: C1, path: B_MD, changes: ["path"] }),
      ]),
    },
    isKind("vault-apply"),
  );
  const intent = rig.snapshot().intents[0];
  assert.ok(intent !== undefined);
  rig.vault.failNextApply(intent.intentId);
  rig.run();
  assert.equal(rig.snapshot().intents.length, 1, "the intent stays recorded");
  assert.equal(rig.snapshot().state.cursor?.seq, 100n, "the page stopped");
  // The user deletes the source while the intent waits: the event is kept (FR-130, FR-144).
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.state.kept, [A_MD]);
  assert.deepEqual(rig.queue(), []);
  rig.input({ kind: "timer", purpose: "retry" });
  const [del] = rig.queue();
  assert.equal(del?.kind, "delete", "once the step settles, the kept event is a real delete");
  assert.deepEqual(del?.base, rev("R1"));
  assert.deepEqual(rig.snapshot().intents, []);
});
