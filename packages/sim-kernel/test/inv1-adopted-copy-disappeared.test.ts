/**
 * INV-1 and a scripted disappearance of an adopted conflict copy (seed 1119, device C). The harness
 * names a disappearance by the ledger's file at the path, and the ledger keeps the adopted copy's
 * local file under the original's logical file (FR-030). The copy's missing item, at the path the
 * harness emptied, is explained by it.
 *
 * Still reported: no disappearance, one at another path or on another device, and one recorded before
 * the device adopted the copy.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const RG1 = rev("RG1");

interface Options {
  readonly gone?: { readonly device: DeviceId; readonly path: VaultPath } | null;
  readonly before?: boolean;
}

/** A's C2 ended as copy G, adopted at Q; its local file then disappears. */
function world(options: Options = {}): World {
  const { gone = { device: A, path: Q } } = options;
  const w = new World();
  const { ledger } = w;
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  const disappear = () => {
    if (gone !== null) ledger.recordScriptedDisappearance({ ...gone, file: F });
  };
  if (options.before) disappear();
  ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  if (!options.before) disappear();
  w.syncDevices();
  w.state.quiescent = true;
  w.dev(A).files = w.dev(A).files.filter((f) => f.path !== Q);
  w.dev(A).items.push({ kind: "missing", path: Q, file: G, contentHash: null });
  return w;
}

const absent = (w: World) =>
  checkInv1(w.state, w.ledger).filter((f) => f.clause === "device:local-absent").length;

describe("INV-1: an adopted copy's local file the harness made disappear", () => {
  test("seed 1119: its missing item is explained", () => {
    assert.equal(absent(world()), 0);
  });

  const nearMisses: [string, Options][] = [
    ["nothing disappeared", { gone: null }],
    ["the disappearance was at another path", { gone: { device: A, path: P } }],
    ["the disappearance was on another device", { gone: { device: B, path: Q } }],
    ["the device had not adopted the copy by then", { before: true }],
  ];
  for (const [name, options] of nearMisses) {
    test(`near miss: ${name}`, () => {
      assert.equal(absent(world(options)), 1);
    });
  }
});
