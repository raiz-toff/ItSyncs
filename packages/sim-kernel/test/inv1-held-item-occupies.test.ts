/**
 * INV-1 and FR-074 (seed 677 at 4 actions, 2026-11-22): after a new epoch, device A's cold start
 * keeps its old file at P as a held item (Table K row 6), and another device's offer then commits a
 * new server file F at P. A binds F at P with no content held and cannot place it, because it never
 * replaces a held item automatically. The standing held item occupies the path, as a blocked file
 * does, so F's difference there is explained (`heldOccupies` in invariants/convergence.ts). Still reported: a binding that holds content, a held
 * item with no held-local outcome behind it, and a held item whose local file changed.
 */
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  F,
  op,
  P,
  World,
} from "./invariant-fixtures.js";

function heldAtP(options: { unheld?: boolean; decided?: boolean; local?: ContentHash } = {}) {
  const w = new World();
  const unheld = options.unheld ?? true;
  if (options.decided ?? true) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OF"),
      kind: "reconcile-offer",
      file: null,
      path: P,
      base: null,
      contentHash: C2,
      fromQueuedOperation: false,
    });
    w.decide(A, "OF", "reconcile-offer", "held-local", { file: null, path: P, hash: C2 });
  }
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: options.local ?? C2 }];
  a.bindings = [{ file: F, path: P, baseHash: C1, ...(unheld ? { unheld: true as const } : {}) }];
  a.items = [{ kind: "held", path: P, file: null, contentHash: C2 }];
  return checkInv1(w.state, w.ledger);
}

describe("a held item occupies the path the server gives another file (FR-074)", () => {
  test("the other file, bound there with no content held, waits for it", () => {
    assertClean(heldAtP());
  });

  test("still reported: the other file's binding holds content", () => {
    assertFinding(heldAtP({ unheld: false }), "INV-1", "device:content", /not exempt/);
  });

  test("still reported: no held-local outcome stands behind the held item", () => {
    assertFinding(heldAtP({ decided: false }), "INV-1", "device:content", /held-local/);
  });

  test("still reported: the local file no longer holds the held content", () => {
    assertFinding(heldAtP({ local: C3 }), "INV-1", "device:content", /not exempt/);
  });
});
