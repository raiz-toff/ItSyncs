/**
 * Decision C left open, settled 2026-11-22 as option A2: B pulls copy G, made by A's conflict copy
 * of C2, before its own conflict copy of C2 comes back `already-present` naming G (FR-030). While
 * B's copy is outstanding, B's user moves the file to archive/a.md, so the move is queued behind the
 * copy. As in the acknowledgement-first order, the move follows the copy: G moves to the user's
 * path, F stays at its path holding C3, and the file the pull wrote at G's old path is removed only
 * once the move commits (INV-3). The checker reports nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_PATH } from "#src/baseline.js";
import { copyPulledFirst } from "./copy-pulled-first.js";

const C2 = "content two";
const C3 = "content three";
const F: string = BASELINE_PATH;
const ARCHIVE = "archive/a.md";

test("FR-030, FR-026, INV-3: a copy pulled before the device's own copy names it, whose move is queued, is moved to the user's path", () => {
  const world = copyPulledFirst();
  world.deviceB.move(F, ARCHIVE);
  world.settle();

  const truth = world.truth();
  const b = truth.devices.find((device) => device.device === "B");
  assert.ok(b !== undefined);
  assert.deepEqual(
    b.files.map((file) => file.path).sort(),
    [ARCHIVE, F].sort(),
    "B holds F and the copy at the user's path, and no stray file",
  );
  world.expect.serverFile(ARCHIVE).toHold(C2);
  world.expect.deviceFile("B", ARCHIVE).toHold(C2);
  world.expect.serverFile(F).toHold(C3);
  world.expect.deviceFile("B", F).toHold(C3);
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
