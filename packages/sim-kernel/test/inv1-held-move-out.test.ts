/**
 * SP-247, orchestrator decision of 2026-11-22: the user moves F into `.trash/`, a path only the
 * server places outside the synced set. The move becomes a delete the guard holds (`delete-held`),
 * F stays live at its old path on the server, and the device leaves the file where the user put it:
 * it keeps its binding and local file at `.trash/a.md`, with a missing item there for the hold.
 * INV-1 accepts that `path` difference while the hold stands. Still reported: after the hold is
 * resolved, a missing item with no held delete, a hold or item naming another file, and a scripted
 * disappearance, which explains a missing file but not one kept at another path.
 */
import { describe, test } from "node:test";
import type { FileId } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  F,
  file,
  hold,
  path,
  World,
} from "./invariant-fixtures.js";

const TRASH = path(".trash/a.md");
const G = file("G");
const H = hold("H1");

/** Device A keeps F, bound and on disk, at `.trash/a.md`, with a missing item there. */
function keptInTrash(itemFile: FileId = F): World {
  const w = new World();
  const device = w.dev(A);
  device.files = device.files.map((f) => ({ ...f, path: TRASH }));
  device.bindings = device.bindings.map((b) => ({ ...b, path: TRASH }));
  device.items.push({ kind: "missing", path: TRASH, file: itemFile, contentHash: null });
  return w;
}

function moveHeld(w: World, heldFile: FileId = F): void {
  w.decide(A, "OM", "move", "delete-held", { file: heldFile, path: TRASH, holdId: H, hash: C1 });
}

describe("INV-1: a move out of the synced set held as a delete (SP-247)", () => {
  test("the file kept where the user put it, with a missing item for the hold, is exempt", () => {
    const w = keptInTrash();
    moveHeld(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("still reported: after the hold is resolved", () => {
    const w = keptInTrash();
    moveHeld(w);
    w.ledger.recordOwnerAction({ action: "accept-hold", target: H });
    w.ledger.recordHoldResolved(H);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /reports no item/);
  });

  test("still reported: a missing item with no held delete", () => {
    const w = keptInTrash();
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /reports no item/);
  });

  test("still reported: the hold names another file", () => {
    const w = keptInTrash();
    moveHeld(w, G);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /reports no item/);
  });

  test("still reported: the missing item names another file", () => {
    const w = keptInTrash(G);
    moveHeld(w, G);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /reports no item/);
  });

  test("still reported: a scripted disappearance does not explain a file kept at another path", () => {
    const w = keptInTrash();
    w.ledger.recordScriptedDisappearance({ device: A, path: TRASH, file: F });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /reports no item/);
  });
});
