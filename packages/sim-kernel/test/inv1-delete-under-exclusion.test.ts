/**
 * INV-1 and a user delete under the device's own selective-sync rule (owner decisions M and AC of
 * 2026-11-23, FR-045). A delete event at a path the device's rules exclude records no delete, so
 * the file stays live on the server and is missing on the device. INV-1 accepts the device's
 * missing item for exactly that: a delete of that file, at that path, on that device, made while
 * a rule of that device excluded the path. Seeds 80 and 300 (mixed, 20 actions) showed it.
 *
 * Still reported: a delete with no rule over the path, a rule that began only after the delete or
 * ended before it, a rule over another folder, another device's delete, no missing item, and a
 * missing item after the user asked to download the file again.
 */
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  F,
  P,
  path,
  World,
} from "./invariant-fixtures.js";

const OTHER = path("notes/other.md");

/** Device A keeps F's binding at P with no local file there, and reports it missing. */
function missingOnA(w: World): void {
  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
}

function reported(w: World): void {
  assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /notes\/a\.md/);
}

describe("INV-1: a file the user deleted under the device's own exclusion (decision AC)", () => {
  test("accepted: the missing item of a file deleted at a path the device's rule excluded", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    missingOnA(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("accepted: the item still stands after the rule ends, until the user decides", () => {
    const w = new World();
    const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.endCause(rule);
    missingOnA(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: a delete at a path no rule of the device covers", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    missingOnA(w);
    reported(w);
  });

  test("still reported: a rule over another folder", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    missingOnA(w);
    reported(w);
  });

  test("still reported: a rule that began only after the delete", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    missingOnA(w);
    reported(w);
  });

  test("still reported: a rule that had ended before the delete", () => {
    const w = new World();
    w.ledger.endCause(w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }));
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    missingOnA(w);
    reported(w);
  });

  test("still reported: another device's rule and delete explain nothing on this device", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: B, pathRule: "notes/" });
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C1 });
    missingOnA(w);
    reported(w);
  });

  test("still reported: a delete of another file under the rule", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserSave({
      device: A,
      path: OTHER,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserDelete({ device: A, path: OTHER, localHash: C2 });
    missingOnA(w);
    reported(w);
  });

  test("still reported: the file gone with no missing item", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== P);
    reported(w);
  });

  test("still reported: the user asked to download the file again and it is not there", () => {
    const w = new World();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordDownloadAgainChoice({ device: A, file: F });
    missingOnA(w);
    reported(w);
  });
});
