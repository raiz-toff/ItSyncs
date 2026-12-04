/**
 * FR-045 in the ledger (after user-choices seed 8): content the user saved in a folder the device's own
 * selective-sync rule excluded by then, and excludes still, is never sent. Nothing reported it when the device
 * otherwise knew the bytes, as after a pulled move of the file out of the folder (seed 33), when an earlier
 * save of the same file waited (seed 26), or in a reconcile in which the rule began.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clauses, commitsNew, queue, read, save, sendCreate, userMove } from "./history-kit.js";
import { A, B, C2, file, P, path, World } from "./invariant-fixtures.js";

const N = path("archive/n.md");
const OUT = path("daily/n.md");
const REPORTED = "G4:excluded-content";

interface Shape {
  readonly rule?: "before the save" | "after it" | "ended" | "other folder" | "other device";
  readonly movedOut?: "the file" | "its folder" | "another file";
  readonly onServer?: boolean;
  readonly elsewhere?: boolean;
}

function sent(shape: Shape = {}): string[] {
  const { rule = "before the save" } = shape;
  const w = new World();
  const begins = () =>
    w.ledger.recordSelectiveSyncRule({
      device: rule === "other device" ? B : A,
      pathRule: rule === "other folder" ? "notes/" : "archive/",
    });
  const cause = rule === "after it" ? null : begins();
  if (shape.elsewhere) {
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  save(w, N, C2, null);
  if (rule === "after it") begins();
  if (shape.onServer) commitsNew(w, "OX", N, C2, file("X"));
  if (rule === "ended" && cause !== null) w.ledger.endCause(cause);
  if (shape.movedOut === "the file") userMove(w, N, OUT);
  if (shape.movedOut === "its folder")
    userMove(w, path("archive") as never, path("daily") as never);
  if (shape.movedOut === "another file") userMove(w, path("archive/m.md"), OUT);
  const at = shape.movedOut === "the file" ? OUT : N;
  read(w, at, C2);
  queue(w, "OC", { path: at }, C2);
  sendCreate(w, "OC", at, C2);
  return clauses(w);
}

describe("content saved in an excluded folder", () => {
  test("is reported when an operation carries it", () => {
    assert.ok(sent().includes(REPORTED));
  });

  test("also when the user moved another file of the folder", () => {
    assert.ok(sent({ movedOut: "another file" }).includes(REPORTED));
  });

  for (const [name, shape] of [
    ["the rule began after the save", { rule: "after it" }],
    ["the rule ended", { rule: "ended" }],
    ["the rule covers another folder", { rule: "other folder" }],
    ["the rule is another device's", { rule: "other device" }],
    ["the user moved the file out of the folder", { movedOut: "the file" }],
    ["the user moved the folder", { movedOut: "its folder" }],
    ["the server had the content already", { onServer: true }],
    ["another device's user saved the same content", { elsewhere: true }],
  ] as [string, Shape][]) {
    test(`near miss: ${name}`, () => {
      assert.ok(!sent(shape).includes(REPORTED));
    });
  }
});
