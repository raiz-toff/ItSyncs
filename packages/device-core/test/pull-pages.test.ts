/** Pull pages (T100: FR-013, FR-048, FR-049). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/effects.js";
import { A_MD, C2, C3, E2, entry, F1, page, pos, Rig, serveContents } from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

function pulling(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(
    new Map([
      ["R101", C2],
      ["R102", C3],
    ]),
  );
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull");
  return rig;
}

test("FR-013: seen is committed, raised to the head, before any entry is applied", () => {
  const rig = pulling();
  const from = rig.emitted.length;
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })], { head: pos(120) }),
  });
  const after = rig.emitted.slice(from);
  const first = after[0];
  assert.ok(first?.kind === "device-commit");
  assert.equal(first.transaction.state?.seen?.seq, 120n);
  assert.equal(first.transaction.putBindings, undefined, "nothing else is in that commit");
  assert.ok(after.findIndex(isKind("vault-apply")) > 0);
});

test("FR-014: the page that answers a pull clears it as outstanding, in the commit raising seen", () => {
  const rig = pulling();
  assert.equal(rig.snapshot().state.outstanding?.kind, "pull");
  const from = rig.emitted.length;
  rig.input({ kind: "response", response: page(rig.counter(), [], { head: pos(100) }) });
  const first = rig.emitted.slice(from)[0];
  assert.ok(first?.kind === "device-commit");
  assert.equal(first.transaction.state?.outstanding, null);
  assert.equal(rig.snapshot().state.outstanding, null, "nothing is left outstanding at the head");
});

test("FR-049: the cursor is saved in one commit at the end of a fully processed page", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C2 }),
      entry({ seq: 102, content: C3 }),
    ]),
  });
  const commits = rig.emitted.filter(isKind("device-commit"));
  const withCursor = commits.filter(
    (c) => c.kind === "device-commit" && c.transaction.state?.cursor?.seq === 102n,
  );
  assert.equal(withCursor.length, 1);
  assert.equal(commits.at(-1), withCursor[0], "the cursor commit is the page's last");
  assert.equal(rig.read(A_MD), C3);
  const state = rig.snapshot().state;
  assert.equal(state.cursor?.seq, 102n);
  assert.deepEqual(state.lastPull, { atHead: true, epoch: "11111111-1111-4111-8111-111111111111" });
});

test("SP-045, SP-046: a page whose start is not the cursor is discarded", () => {
  for (const start of [pos(90), pos(110)]) {
    const rig = pulling();
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 111, content: C2 })], { start, end: pos(111) }),
    });
    assert.equal(rig.snapshot().state.cursor?.seq, 100n);
    assert.equal(rig.read(A_MD), "content one");
    assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "page-start-differs" });
  }
});

test("FR-048: a page at the cursor's sequence with another history check starts a reconcile", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })], { start: pos(100, "other") }),
  });
  assert.equal(rig.state.phase.kind, "cold-start");
  assert.equal(rig.read(A_MD), "content one", "nothing is applied");
  assert.equal(rig.snapshot().state.seen?.seq, 100n);
});

test("FR-048: a head below the durable seen position in the same epoch starts a reconcile", () => {
  const rig = Rig.synced();
  rig.store.commit({ state: { ...rig.snapshot().state, seen: pos(150) } });
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [], { head: pos(120), end: pos(100) }),
  });
  assert.equal(rig.state.phase.kind, "cold-start");
});

test("FR-017: a page under another epoch is not applied", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })], { epoch: E2 }),
  });
  assert.equal(rig.read(A_MD), "content one");
  assert.equal(rig.snapshot().state.cursor?.seq, 100n);
});

test("FR-057: a page that states more remain makes the continuation due at once", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })], {
      more: true,
      head: pos(102),
    }),
  });
  const next = rig.lastSent();
  assert.equal(next.kind, "pull");
  assert.equal(next.cursor?.seq, 101n);
});

test("SP-044: a crash before the cursor is saved re-applies the page with no change", () => {
  const rig = pulling();
  rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, content: C2 }),
        entry({ seq: 102, content: C3, file: "F2" as never, path: "notes/z.md" as never }),
      ]),
    },
    (effect) =>
      effect.kind === "transfer" &&
      effect.request.kind === "download" &&
      "revision" in effect.request.source &&
      effect.request.source.revision.revision === "R102",
  );
  assert.equal(rig.read(A_MD), C2, "the first entry was applied");
  rig.crash();
  assert.equal(rig.snapshot().state.cursor?.seq, 100n);
  rig.boot();
  const before = rig.emitted.length;
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C2 }),
      entry({ seq: 102, content: C3, file: "F2" as never, path: "notes/z.md" as never }),
    ]),
  });
  const reapplied = rig.emitted
    .slice(before)
    .filter((e) => e.kind === "vault-apply" && e.intent.path === A_MD);
  assert.deepEqual(reapplied, [], "entry 101 is skipped by its applied sequence");
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.read("notes/z.md" as never), C3);
  assert.equal(rig.snapshot().state.cursor?.seq, 102n);
});

test("FR-049: a failure to apply does not advance the cursor", () => {
  const rig = Rig.synced();
  rig.respondTransfer = () => null;
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  assert.equal(rig.snapshot().state.cursor?.seq, 100n);
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 100n);
  assert.ok(rig.timers.includes("retry"));
});
