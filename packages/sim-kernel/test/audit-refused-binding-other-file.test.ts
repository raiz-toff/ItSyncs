/**
 * AUDIT: expected to FAIL on this branch (the second test; the first is a passing control).
 *
 * Target: `keptAtForRecordedCause` / `boundHere` in `src/invariants/device.ts`, commit 330ea4f
 * (INV-7 `latest-at-quiescence`, decision AM, FR-044).
 *
 * The clause `boundHere(device, cause.file, local.path)` accepts ANY version whose bytes are in the
 * local file at a path the device reports as bound to the refused file. It never asks that the
 * version be a version of that file.
 *
 * Wrong behaviour: A's move of F from P to Q was refused (`path-collision`), so F stays bound at P
 * while the user's file is at Q. The user then creates a NEW file at P. FR-044 / decision AM: "a
 * blocked item withholds only the saves of the file it names: a save of another file that stands at
 * that path is recorded as an edit of that file, or onto that file's own queued create, so the
 * user's content reaches the server." The device here never reads, queues or sends the new file:
 * its content is nowhere on the server at quiescence. This is the pre-AM device bug (withholding by
 * path, not by file), and INV-7 `latest-at-quiescence` must report it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");

/** The findings for the new file's content, with F bound at P or with no binding at all. */
function run(bound: boolean) {
  const w = new World();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: Q,
    base: R1,
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  // The user's new file at P: no prior content there, derived from nothing.
  const created = w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  const moved = w.ledger.identity.occupant(A, Q);
  // Set-up checks: the ledger itself counts the new file as another logical file than F's.
  assert.ok(moved !== null, "the ledger has F's local file at Q");
  assert.notEqual(
    w.ledger.identity.canonical(created.logical),
    w.ledger.identity.canonical(moved.logical),
    "the new file at P is not the logical file the user moved to Q",
  );
  assert.ok(
    !w.ledger.identity.familyOf(created.logical).has(F),
    "server file F is not in the new file's family",
  );
  // The device: F's file at Q, the new file at P, nothing queued or sent for the new file.
  w.dev(A).files = [
    { path: Q, contentHash: C1 },
    { path: P, contentHash: C2 },
  ];
  w.dev(A).bindings = bound ? [{ file: F, path: P, baseHash: C1 }] : [];
  const findings = checkInv7(w.state, w.ledger);
  return {
    findings,
    latest: findings.filter((f) => f.clause === "latest-at-quiescence" && f.message.includes(C2)),
  };
}

describe("AUDIT 330ea4f: a blocked item of F must not cover another file's save at F's bound path", () => {
  test("control (passes): with F bound nowhere the unoffered new file is reported", () => {
    assert.equal(run(false).latest.length, 1);
  });

  test("a new file the user created at the path F left is never offered: reported", () => {
    const { findings, latest } = run(true);
    assert.equal(
      latest.length,
      1,
      `expected INV-7 latest-at-quiescence for ${C2}, got ${JSON.stringify(findings)}`,
    );
  });
});
