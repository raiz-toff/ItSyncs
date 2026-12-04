import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { OUTCOMES, type Outcome, TABLE_O } from "@obsidockd/protocol";
import {
  ACKNOWLEDGING_OUTCOMES,
  GhostLedger,
  isAcknowledgingOutcome,
  isValidAcknowledgement,
  pathRuleCovers,
} from "#src/ghost/ledger.js";
import { checkRunInvariants } from "#src/invariants/index.js";
import { A, B, C1, C2, E1, E2, F, hold, op, P, path, rev, World } from "./invariant-fixtures.js";

const SRC = new URL("../../src/", import.meta.url);

function sourcesIn(dir: string): string[] {
  return readdirSync(new URL(dir, SRC))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => readFileSync(new URL(`${dir}/${name}`, SRC), "utf8"));
}

test("the ledger and the checkers import nothing from the cores", () => {
  const sources = [...sourcesIn("ghost"), ...sourcesIn("invariants")];
  assert.ok(sources.length >= 5);
  for (const source of sources) {
    assert.doesNotMatch(source, /@obsidockd\/(device-core|server-core)/);
  }
});

test("the ledger imports only types from the protocol package", () => {
  const sources = sourcesIn("ghost");
  assert.ok(sources.length >= 2);
  for (const source of sources) {
    const imports = source.match(/^import .* from "@obsidockd\/protocol";$/gm) ?? [];
    for (const line of imports) assert.match(line, /^import type /);
  }
});

test("the ledger's own acknowledging outcomes equal Table O's acknowledging class", () => {
  const fromTable = TABLE_O.filter((row) => row.class === "acknowledging").map((r) => r.outcome);
  assert.deepEqual([...ACKNOWLEDGING_OUTCOMES], fromTable);
  for (const outcome of OUTCOMES as readonly Outcome[]) {
    assert.equal(isAcknowledgingOutcome(outcome), fromTable.includes(outcome));
  }
});

test("every record takes a later ledger time than the one before it", () => {
  const ledger = new GhostLedger();
  const first = ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  const stamp = ledger.stamp();
  const second = ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  assert.ok(first.at < stamp && stamp < second.at);
});

test("a recorded fact cannot be changed afterwards", () => {
  const ledger = new GhostLedger();
  const record = ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  assert.throws(() => {
    (record as { device: string }).device = B;
  }, TypeError);
});

test("the epoch at a ledger time is the last one recorded by then", () => {
  const ledger = new GhostLedger();
  assert.equal(ledger.epochAt(ledger.stamp()), null);
  ledger.recordEpoch(E1);
  const during = ledger.stamp();
  ledger.recordEpoch(E2);
  assert.equal(ledger.epochAt(during), E1);
  assert.equal(ledger.epochAt(ledger.stamp()), E2);
});

test("a retried send keeps the first send of the operation", () => {
  const ledger = new GhostLedger();
  const sent = {
    device: A,
    operationId: op("O"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R1"),
    contentHash: C2,
  } as const;
  const first = ledger.recordOperationSent(sent);
  const retry = ledger.recordOperationSent(sent);
  assert.equal(retry.at, first.at);
  assert.equal(ledger.log.sent.length, 1);
});

test("a save that changes nothing at its path owes nothing new, though it is its own version", () => {
  const ledger = new GhostLedger();
  const base = { device: A, path: P, derivedFromHash: C1 };
  ledger.recordUserSave({ ...base, contentHash: C1, priorLocalHash: C1 });
  ledger.recordUserSave({ ...base, contentHash: C2, priorLocalHash: C1 });
  assert.deepEqual(
    ledger.versions(A).map((v) => v.contentHash),
    [C2],
  );
  assert.deepEqual(ledger.versions(B), []);
  const { saves } = ledger.log;
  assert.notEqual(saves[0]?.version, saves[1]?.version, "every save gets its own version ID");
});

test("a move delivered for one file cannot be borrowed by a new file at its old path", () => {
  const w = new World();
  const Q = path("notes/b.md");
  w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C1, path: Q });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
  // A new file at the old path, whose bytes happen to match.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  assert.ok(!w.ledger.identity.deliveredMove(A, P, Q));

  const honest = new World();
  honest.commit({ op: "O2", rev: "R2", kind: "edit", hash: C1, path: Q });
  honest.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
  assert.ok(honest.ledger.identity.deliveredMove(A, P, Q));
});

test("an acknowledgement is valid only when its epoch and named content match", () => {
  const w = new World();
  assert.ok(isValidAcknowledgement(w.acknowledge(A, "O", "committed", rev("R"), C2)));
  assert.ok(
    !isValidAcknowledgement(w.acknowledge(A, "O", "stale", rev("R"), C2)),
    "a non-acknowledging outcome",
  );
  assert.ok(
    !isValidAcknowledgement(w.acknowledge(A, "O", "committed", rev("R"), C2, { heldEpoch: E2 })),
    "another epoch",
  );
  assert.ok(
    !isValidAcknowledgement(w.acknowledge(A, "O", "committed", rev("R"), C2, { revisionHash: C1 })),
    "a revision holding other content",
  );
});

test("outcomes produce the causes INV-1 accepts, and other outcomes produce none", () => {
  const w = new World();
  const before = w.ledger.log.causes.length;
  w.decide(A, "O2", "edit", "committed", { hash: C2 });
  w.decide(A, "O3", "edit", "stale", { hash: C2 });
  assert.equal(w.ledger.log.causes.length, before);

  w.decide(A, "O4", "create", "path-collision", { hash: C2 });
  w.decide(A, "O5", "create", "path-rejected", { hash: C2 });
  w.decide(A, "O6", "create", "not-representable", { hash: C2 });
  w.decide(A, "O7", "reconcile-offer", "held-local", { hash: C2 });
  w.decide(A, "O8", "delete", "delete-held", { holdId: hold("H") });
  assert.deepEqual(
    w.ledger.log.causes.slice(before).map((c) => c.kind),
    ["path-outcome", "path-outcome", "not-representable", "held-local", "delete-held"],
  );
});

test("a decision for a server-origin operation produces no device cause", () => {
  const w = new World();
  const before = w.ledger.log.causes.length;
  w.decide(null, "O2", "create", "path-collision", { hash: C2 });
  assert.equal(w.ledger.log.causes.length, before);
});

test("a held-local cause ends when the user changes or deletes that file", () => {
  const changed = new World();
  changed.decide(A, "O", "reconcile-offer", "held-local", { hash: C2 });
  const [cause] = changed.ledger.log.causes;
  assert.ok(cause);
  assert.ok(changed.ledger.causeInForce(cause));
  changed.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C1,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  assert.ok(!changed.ledger.causeInForce(cause));

  const deleted = new World();
  deleted.decide(A, "O", "reconcile-offer", "held-local", { hash: C2 });
  const [other] = deleted.ledger.log.causes;
  assert.ok(other);
  deleted.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  assert.ok(!deleted.ledger.causeInForce(other));
});

test("a rollback removes revisions from the file's line and starts a new generation", () => {
  const w = new World();
  w.edit(A, "O2", "R2", C2, rev("R1"), C1);
  assert.equal(w.ledger.generation, 0);
  w.ledger.recordRollback({
    removedRevisions: [rev("R2")],
    removedHashes: [],
    removedUndoPoints: [],
  });
  assert.equal(w.ledger.generation, 1);
  w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C2 });
  const r3 = w.ledger.revision(rev("R3"));
  assert.deepEqual(
    r3?.lineBefore.map((r) => r.revisionId),
    [rev("R1")],
  );
  assert.ok(w.ledger.revision(rev("R2")), "a removed revision can still be looked up by ID");
});

test("the run check passes a converged world and reports a violated invariant", () => {
  const clean = new World();
  assert.deepEqual(checkRunInvariants(clean.state, clean.ledger), []);

  const broken = new World();
  broken.dev(A).files = [];
  const invariants = checkRunInvariants(broken.state, broken.ledger).map((f) => f.invariant);
  assert.deepEqual(invariants, ["INV-1"]);
});

test("the run check judges INV-1 only at quiescence", () => {
  const w = new World();
  w.state.quiescent = false;
  w.dev(A).files = [];
  assert.deepEqual(checkRunInvariants(w.state, w.ledger), []);
});

test("a selective-sync rule covers a folder or an exact path, not a similar name", () => {
  assert.ok(pathRuleCovers("private/", path("private/a.md")));
  assert.ok(!pathRuleCovers("private/", path("private2/a.md")));
  assert.ok(pathRuleCovers("a.md", path("a.md")));
  assert.ok(!pathRuleCovers("a.md", path("a.md.bak")));
});
