/**
 * AUDIT: expected to FAIL on this branch (the second test; the first is a passing control).
 *
 * Target: `replacingSave` / `supersededBeforeAnyRead` in `src/invariants/shared.ts` and
 * `latestVersions` in `src/invariants/device.ts`, as commits b294dfa and 37be783 left them
 * (decisions E and F composed: `sameOrMovedFile`, "a later save supersedes").
 *
 * Both rules count ANY later user save in the same logical file as replacing the version "in its
 * file". After an unobserved move the ledger gives the moved local file a NEW logical file with a
 * stand-in version that is no user save (`GhostIdentity.unobservedMove`), and a file the user then
 * saves at the vacated path CONTINUES the old logical file. That save therefore "replaces" the
 * moved version, although it never touched its bytes: they are in the user's file at the new path.
 * The moved version is then neither the latest of any file nor owed as a superseded one, and no
 * user save stands for the moved file, so INV-7 asks nothing at all about its content.
 *
 * Wrong behaviour: A is down. The user saves C2 in F at P, moves the file to Q, and writes a new
 * note C3 at P. A restarts, pushes C3 as an edit of F, never offers the file at Q, and the file at
 * Q does not survive on A's disk. The user's C2 is on no device and nowhere on the server. Under
 * INV-7 "the latest version of every logical file is never exempt and must survive".
 *
 * Note: while the un-offered file is still on A's disk, INV-1 `device:unbound-local` reports it;
 * INV-7 is silent either way. Once it is gone from the disk only INV-3 `local-removal` could
 * speak, and only if the harness saw a removal (not an overwrite or a machine move).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");

/** `newNote`: whether the user also wrote a new file at the path the moved file left. */
function run(newNote: boolean) {
  const w = new World();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  if (newNote) {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  if (newNote) {
    // A reads the new note at P and pushes it as an edit of F; it is committed and acknowledged.
    w.edit(A, "O2", "R2", C3, R1, C1);
    for (const device of [A, B]) {
      w.dev(device).files = [{ path: P, contentHash: C3 }];
      w.dev(device).bindings = [{ file: F, path: P, baseHash: C3 }];
    }
  } else {
    w.dev(A).files = [];
  }
  // The moved file at Q: never read, never offered, and not on A's disk any more.
  const findings = checkInv7(w.state, w.ledger);
  return { findings, aboutC2: findings.filter((f) => f.message.includes(C2)) };
}

describe("AUDIT b294dfa/37be783: a save at the vacated path does not supersede the moved file's version", () => {
  test("control (passes): moved while down and lost, with no new note at the old path: reported", () => {
    assert.ok(run(false).aboutC2.length >= 1);
  });

  test("moved while down and lost, with a new note saved at the old path: reported", () => {
    const { findings, aboutC2 } = run(true);
    assert.ok(
      aboutC2.length >= 1,
      `expected an INV-7 finding for ${C2} (the moved file's content), got ${JSON.stringify(findings)}`,
    );
  });
});
