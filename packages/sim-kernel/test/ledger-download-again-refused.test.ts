/**
 * FR-134 (owner ruling of 2026-12-01; extended survey seeds 134, 280 and 400): `download-again` is not
 * offered for a missing file whose own move the server refused, so a choice made then ends no cause of
 * the missing item, and one made before waits for the fix of the path. Every other choice still ends it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, FileId } from "@obsidockd/protocol";
import { A, B, C1, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/b.md");
const R = path("notes/c.md");

type Step =
  | "movedIn"
  | "ruled"
  | "included"
  | "missing"
  | "refused"
  | "fixed"
  | "edited"
  | "chosen"
  | "taken"
  | "ended"
  | "crash";

/** Plays the steps in order; `of` and `on` are whose move the server refuses. */
function standsAfter(steps: readonly Step[], of: FileId = F, on: DeviceId = A): boolean {
  const w = new World();
  let cause = null;
  let rule = null;
  const move = (id: string, outcome: "path-collision" | "committed", device = on) => {
    w.ledger.recordOperationSent({
      device,
      operationId: op(id),
      kind: "move",
      file: of,
      path: outcome === "committed" ? R : Q,
      base: rev("R1"),
      contentHash: null,
    });
    w.decide(device, id, "move", outcome, { file: of, path: outcome === "committed" ? R : Q });
  };
  for (const step of steps) {
    if (step === "missing") {
      cause = w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    }
    if (step === "refused") move("O1", "path-collision");
    if (step === "fixed") move("O2", "committed");
    if (step === "edited") {
      w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C1, file: F, path: P, origin: "web" });
    }
    if (step === "ruled") {
      rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "daily/" });
    }
    if (step === "movedIn") {
      const to = path("daily/a.md");
      w.commit({ op: "OI", rev: "RI", kind: "move", hash: C1, file: F, path: to, origin: "web" });
    }
    if (step === "included" && rule !== null) w.ledger.endCause(rule);
    if (step === "taken") w.ledger.noteDownloadsTaken(A, [F]);
    if (step === "ended") w.ledger.noteDownloadsTaken(A, []);
    if (step === "crash") w.ledger.recordDeviceCrash({ device: A });
    if (step === "chosen") w.ledger.recordDownloadAgainChoice({ device: A, file: F });
  }
  assert.ok(cause !== null);
  return w.ledger.causeInForce(cause);
}

describe("a download-again choice counts only where it is offered", () => {
  test("one made while the file's own move is refused ends nothing, also once it is fixed", () => {
    assert.ok(standsAfter(["missing", "refused", "chosen"]));
    assert.ok(standsAfter(["missing", "refused", "edited", "chosen"]));
    assert.ok(standsAfter(["missing", "refused", "chosen", "fixed"]));
  });

  test("one made before waits for the fix of the path", () => {
    assert.ok(standsAfter(["missing", "chosen", "refused"]));
    assert.equal(standsAfter(["missing", "chosen", "refused", "fixed"]), false);
  });

  test("user-choices seeds 22 and 29: one a crash took before the device had it durably asks for nothing", () => {
    assert.ok(standsAfter(["missing", "chosen", "crash"]));
    assert.ok(standsAfter(["missing", "taken", "ended", "chosen", "crash"]));
    assert.equal(standsAfter(["missing", "chosen", "taken", "crash"]), false);
    assert.equal(standsAfter(["missing", "taken", "chosen", "crash"]), false);
    assert.equal(standsAfter(["missing", "crash", "chosen"]), false);
    assert.equal(standsAfter(["missing", "chosen", "crash", "chosen"]), false);
  });

  test("user-choices seed 960: one for a file the server holds where the device's rule excludes it waits for the rule", () => {
    const ruledOut = (...steps: Step[]) => standsAfter(["missing", "movedIn", ...steps]);
    assert.ok(ruledOut("ruled", "chosen"));
    assert.ok(ruledOut("chosen", "ruled"));
    assert.ok(ruledOut("ruled", "chosen", "included"));
    assert.equal(ruledOut("chosen", "ruled", "included"), false);
    assert.equal(ruledOut("ruled", "chosen", "taken", "included"), false);
    assert.equal(ruledOut("ruled", "included", "chosen"), false);
    assert.equal(standsAfter(["missing", "ruled", "chosen"]), false, "the server has it elsewhere");
  });

  test("near misses: no refusal, one fixed before the choice, another file's or another device's", () => {
    assert.equal(standsAfter(["missing", "chosen"]), false);
    assert.equal(standsAfter(["missing", "refused", "fixed", "chosen"]), false);
    assert.equal(standsAfter(["missing", "refused", "chosen"], G), false);
    assert.equal(standsAfter(["missing", "refused", "chosen"], F, B), false);
  });
});
