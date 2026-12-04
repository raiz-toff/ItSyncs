import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRunInvariants } from "#src/invariants/index.js";
import { C2, C3, op, World } from "./invariant-fixtures.js";

test("P4 review: an entry replaced at the same sequence by another operation's entry is lost", () => {
  const w = new World();
  w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
  w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
  // The store's journal now holds, at 102, an entry of an operation the ledger never saw committed.
  w.state.server.journal = w.state.server.journal.map((entry) =>
    entry.seq === 102n ? { ...entry, operationId: op("O9") } : entry,
  );
  const findings = checkRunInvariants(w.state, w.ledger);
  const lost = findings.filter((f) => f.clause === "entry-lost");
  assert.ok(
    lost.length > 0,
    `entry 102 of O2 is gone; findings: ${JSON.stringify(findings.map((f) => `${f.invariant}/${f.clause}`))}`,
  );
});
