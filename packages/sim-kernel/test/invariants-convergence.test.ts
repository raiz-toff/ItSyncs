import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, Seq, VaultPath } from "@obsidockd/protocol";
import { checkInv1, checkInv2, checkInv10 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  E1,
  E2,
  F,
  file,
  hold,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const G = file("G");

/** A world where device A's local file at P holds C2 instead of the server's C1. */
function divergedContent(): World {
  const w = new World();
  const local = w.dev(A).files[0];
  assert.ok(local);
  local.contentHash = C2;
  return w;
}

/** A world where device A has no binding or file for the live file F. */
function absentOnA(): World {
  const w = new World();
  w.dev(A).files = [];
  w.dev(A).bindings = [];
  return w;
}

/** A world where device A holds an extra local file at Q that no binding covers. */
function extraLocal(hash = C2): World {
  const w = new World();
  w.dev(A).files.push({ path: Q, contentHash: hash });
  return w;
}

describe("INV-1 device convergence", () => {
  test("passes when every device matches the server's live files", () => {
    const w = new World();
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("fails when a live file has no binding", () => {
    const w = absentOnA();
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /device A.*F/);
  });

  test("fails when a bound file is absent from the disk", () => {
    const w = new World();
    w.dev(A).files = [];
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no local file/);
  });

  test("fails when a bound file is at another path", () => {
    const w = new World();
    const binding = w.dev(A).bindings[0];
    assert.ok(binding);
    binding.path = Q;
    w.dev(A).files = [{ path: Q, contentHash: C1 }];
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /notes\/b\.md/);
  });

  test("fails when the local content differs", () => {
    const w = divergedContent();
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /holds sha256:c2/);
  });

  test("fails when the binding records another base hash, even with the right bytes", () => {
    const w = new World();
    const binding = w.dev(A).bindings[0];
    assert.ok(binding);
    binding.baseHash = C2;
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /records base/);
  });

  test("fails when a device stays bound to a file the server deleted", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:bound-not-live", /not live/);
  });

  test("fails on a local file no binding covers", () => {
    const w = extraLocal();
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no binding/);
  });
});

describe("INV-1 blocked items", () => {
  const reportBlocked = (w: World): void => {
    w.dev(A).items.push({ kind: "blocked", path: Q, file: null, contentHash: C2 });
  };

  test("a path-collision outcome exempts the reported item", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(A, "O2", "create", "path-collision", { file: null, path: Q, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a path-rejected outcome exempts the reported item", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(A, "O2", "create", "path-rejected", { file: null, path: Q, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a not-representable outcome exempts the reported item", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(A, "O2", "create", "not-representable", { file: null, path: Q, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a scripted local obstacle exempts the reported item", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "blocked", path: P, file: F, contentHash: null });
    w.ledger.recordLocalObstacle({ device: A, path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a scripted verification failure exempts the reported item", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "blocked", path: P, file: F, contentHash: null });
    w.ledger.recordVerificationFailure({ device: A, path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: the device's claim alone exempts nothing", () => {
    const w = extraLocal();
    reportBlocked(w);
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-local",
      /blocked: the ledger records no path outcome/,
    );
  });

  test("near miss: a recorded cause the device does not report exempts nothing", () => {
    const w = extraLocal();
    w.decide(A, "O2", "create", "path-collision", { file: null, path: Q, hash: C2 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /reports no item/);
  });

  test("near miss: a cause recorded for another device exempts nothing", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(B, "O2", "create", "path-collision", { file: null, path: Q, hash: C2 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no path outcome/);
  });

  test("near miss: a cause recorded for another path exempts nothing", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(A, "O2", "create", "path-collision", {
      file: null,
      path: path("notes/c.md"),
      hash: C2,
    });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no path outcome/);
  });

  test("near miss: a cause of the wrong kind exempts nothing", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no path outcome/);
  });

  test("near miss: the fix was acknowledged, so the outcome no longer stands", () => {
    const w = extraLocal();
    reportBlocked(w);
    w.decide(A, "O2", "create", "path-collision", { file: null, path: Q, hash: C2 });
    w.decide(A, "O3", "create", "committed", { file: null, path: Q, hash: C2 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /has ended/);
  });

  test("near miss: a scripted obstacle the schedule removed no longer stands", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "blocked", path: P, file: F, contentHash: null });
    w.ledger.endCause(w.ledger.recordLocalObstacle({ device: A, path: P, file: F }));
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /has ended/);
  });

  test("near miss: the file no longer holds the content the server refused", () => {
    const w = extraLocal(C3);
    reportBlocked(w);
    w.decide(A, "O2", "create", "path-collision", { file: null, path: Q, hash: C2 });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-local",
      /no longer holds the content/,
    );
  });
});

describe("INV-1 held items", () => {
  const held = (w: World): void => {
    w.dev(A).items.push({ kind: "held", path: Q, file: null, contentHash: C2 });
  };

  test("a held-local outcome in the current epoch exempts the reported item", () => {
    const w = extraLocal();
    held(w);
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: the device's claim alone exempts nothing", () => {
    const w = extraLocal();
    held(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no held-local/);
  });

  test("near miss: a held-local outcome from an earlier epoch exempts nothing", () => {
    const w = extraLocal();
    held(w);
    w.decide(A, "O2", "reconcile-offer", "held-local", {
      file: null,
      path: Q,
      hash: C2,
      epoch: E1,
    });
    w.state.server.currentEpoch = E2;
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /earlier epoch/);
  });

  test("near miss: an outcome for other content exempts nothing", () => {
    const w = extraLocal();
    held(w);
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C3 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no held-local/);
  });

  test("near miss: the user changed the file after the outcome", () => {
    const w = extraLocal();
    held(w);
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /has ended/);
  });

  test("near miss: the local file holds other bytes than the held hash", () => {
    const w = extraLocal(C3);
    held(w);
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-local",
      /does not hold the held content/,
    );
  });

  test("near miss: a held item cannot excuse a bound file with different content", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "held", path: P, file: F, contentHash: C2 });
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: F, path: P, hash: C2 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /reports no item/);
  });
});

// Machine-interface rule 2a: a file the device has never held gets no item of its own while a
// local file the device keeps occupies its path; the occupying file's item stands for it. Here the
// occupier is a held item (FR-074), as after a cold start that kept an offer `held-local` and a
// later pull created a new server file at the same path (seed 276, device D).
describe("INV-1 a held item occupying a never-held file's path", () => {
  const occupiedByHeld = (
    options: { unheld?: boolean; localHash?: ContentHash; outcome?: boolean } = {},
  ): World => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: Q });
    w.syncDevices();
    const device = w.dev(A);
    device.files = device.files.filter((f) => f.path !== Q);
    device.files.push({ path: Q, contentHash: options.localHash ?? C2 });
    device.bindings = device.bindings.filter((b) => b.file !== G);
    device.bindings.push(
      options.unheld === false
        ? { file: G, path: Q, baseHash: C3 }
        : { file: G, path: Q, baseHash: C3, unheld: true },
    );
    device.items.push({ kind: "held", path: Q, file: null, contentHash: C2 });
    if (options.outcome !== false) {
      w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    }
    return w;
  };

  test("a file never held that waits behind a held file at its path is explained by the held item", () => {
    const w = occupiedByHeld();
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a file the device once held is not explained by a held file at its path", () => {
    const w = occupiedByHeld({ unheld: false });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /file G holds/);
  });

  test("near miss: a held item with no held-local outcome explains nothing", () => {
    const w = occupiedByHeld({ outcome: false });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no held-local/);
  });

  test("near miss: the local file no longer holds the held content", () => {
    const w = occupiedByHeld({ localHash: C1 });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /does not hold the held content/,
    );
  });
});

describe("INV-1 missing items", () => {
  const missing = (w: World): void => {
    w.dev(A).items.push({ kind: "missing", path: P, file: F, contentHash: null });
  };

  test("a delete-held outcome exempts the reported item", () => {
    const w = absentOnA();
    missing(w);
    w.decide(A, "O2", "delete", "delete-held", { holdId: hold("H1") });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a scripted disappearance exempts the reported item", () => {
    const w = absentOnA();
    missing(w);
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: the device's claim alone exempts nothing", () => {
    const w = absentOnA();
    missing(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /no delete-held/);
  });

  test("near miss: the hold has been resolved", () => {
    const w = absentOnA();
    missing(w);
    w.decide(A, "O2", "delete", "delete-held", { holdId: hold("H1") });
    w.ledger.recordOwnerAction({ action: "accept-hold", target: hold("H1") });
    w.ledger.recordHoldResolved(hold("H1"));
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /resolved/);
  });

  test("near miss: the user chose to download the file again", () => {
    const w = absentOnA();
    missing(w);
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    w.ledger.recordDownloadAgainChoice({ device: A, file: F });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /downloaded again/);
  });

  test("near miss: the disappearance was scripted on another device", () => {
    const w = absentOnA();
    missing(w);
    w.ledger.recordScriptedDisappearance({ device: B, path: P, file: F });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /no delete-held/);
  });

  test("near miss: the hold names another file", () => {
    const w = absentOnA();
    missing(w);
    w.decide(A, "O2", "delete", "delete-held", { file: G, holdId: hold("H1") });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /no delete-held/);
  });

  test("near miss: a missing item cannot excuse a file that is present with other content", () => {
    const w = divergedContent();
    missing(w);
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /reports no item/);
  });
});

describe("INV-1 quarantine, placeholder and exclusion", () => {
  test("a scripted capability exempts a quarantine", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: P, file: F });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a quarantine with no scripted capability", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /no scripted capability/,
    );
  });

  test("near miss: a quarantine whose capability has ended", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    w.ledger.endCause(
      w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: P, file: F }),
    );
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /has ended/);
  });

  /** A file limit on A that the server's current revision of F, R1 holding C1, is over. */
  const fileLimit = (w: World, revisionId = R1, device = A) =>
    w.ledger.recordFileLimit({
      device,
      path: P,
      file: F,
      revisionId,
      contentHash: C1,
      size: 300,
      limit: 100,
    });

  const placeholder = (w: World) =>
    w.dev(A).items.push({ kind: "placeholder", path: P, file: F, contentHash: null });

  test("a file limit naming the current revision exempts a placeholder", () => {
    const w = divergedContent();
    placeholder(w);
    fileLimit(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a placeholder with no file limit", () => {
    const w = divergedContent();
    placeholder(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no file limit/);
  });

  test("near miss: a placeholder whose file limit has ended", () => {
    const w = divergedContent();
    placeholder(w);
    w.ledger.endCause(fileLimit(w));
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /has ended/);
  });

  test("near miss: R4-M3 a file limit on an older revision does not exempt the current one", () => {
    const w = divergedContent();
    placeholder(w);
    fileLimit(w);
    // F became small again at R2, and the limit's cause still stands but names R1.
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /current revision is not the one/,
    );
  });

  test("a later file limit on the new current revision exempts it again", () => {
    const w = divergedContent();
    placeholder(w);
    fileLimit(w);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C3 });
    w.dev(B).files = [{ path: P, contentHash: C3 }];
    w.dev(B).bindings = [{ file: F, path: P, baseHash: C3 }];
    fileLimit(w, rev("R2"));
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a file limit on a revision the file never had", () => {
    const w = divergedContent();
    placeholder(w);
    fileLimit(w, rev("R9"));
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /current revision is not the one/,
    );
  });

  test("near miss: a file limit on another device does not exempt", () => {
    const w = divergedContent();
    placeholder(w);
    fileLimit(w, R1, B);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no file limit/);
  });

  test("near miss: a capability of the other kind does not exempt", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    fileLimit(w);
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /no scripted capability/,
    );
  });

  test("near miss: a quarantine capability does not exempt a placeholder", () => {
    const w = divergedContent();
    placeholder(w);
    w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: P, file: F });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no file limit/);
  });

  test("near miss: a quarantine capability for another file does not exempt", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    w.ledger.recordDeviceCapability({ device: A, itemKind: "quarantine", path: Q, file: G });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /no scripted capability/,
    );
  });

  test("near miss: a capability scripted on another device does not exempt", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "quarantine", path: P, file: F, contentHash: null });
    w.ledger.recordDeviceCapability({ device: B, itemKind: "quarantine", path: P, file: F });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /no scripted capability/,
    );
  });

  test("a selective-sync rule exempts an excluded file under its folder", () => {
    const w = absentOnA();
    w.dev(A).items.push({ kind: "excluded", path: P, file: F, contentHash: null });
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: an exclusion with no rule", () => {
    const w = absentOnA();
    w.dev(A).items.push({ kind: "excluded", path: P, file: F, contentHash: null });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-live",
      /no selective-sync/,
    );
  });

  test("near miss: a rule for a folder with a similar name", () => {
    const w = absentOnA();
    w.dev(A).items.push({ kind: "excluded", path: P, file: F, contentHash: null });
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "note/" });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-live",
      /no selective-sync/,
    );
  });

  test("near miss: a rule the schedule has ended", () => {
    const w = absentOnA();
    w.dev(A).items.push({ kind: "excluded", path: P, file: F, contentHash: null });
    w.ledger.endCause(w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }));
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /has ended/);
  });

  // Seed 10 at 42 actions, with later timing: the device edits a bound file inside a folder it just
  // excluded and reports no item at that path at all. The rule itself explains the edit.
  const saveC2 = (w: World): void => {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  };

  test("a rule in force explains a bound file's content the user saved after it, with no item", () => {
    const w = divergedContent();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    saveC2(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  // The device took the save in (a queue item of it reached its store) before the rule began.
  const recordC2 = (w: World): void => {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.recordEdit(A, C2);
  };

  test("near miss: content saved and recorded before the rule took effect is not explained by it", () => {
    const w = divergedContent();
    saveC2(w);
    recordC2(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  // Seed 969 at 15 actions: the device queued a create and crashed; while it was down the user saved
  // the file again, and the rule began before it started. It sends the create, binds the file, and
  // first meets the later content under its rule, so it rightly sends nothing for it.
  test("a rule in force explains a bound file's content saved while the device was down, before its restart under the rule", () => {
    const w = divergedContent();
    w.ledger.recordDeviceCrash({ device: A });
    saveC2(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordDeviceRestart(A);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: content the device recorded after a restart before the rule began is not explained", () => {
    const w = divergedContent();
    w.ledger.recordDeviceCrash({ device: A });
    saveC2(w);
    w.ledger.recordDeviceRestart(A);
    recordC2(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  test("near miss: content first seen under a rule that has since ended is not explained", () => {
    const w = divergedContent();
    w.ledger.recordDeviceCrash({ device: A });
    saveC2(w);
    const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordDeviceRestart(A);
    w.ledger.endCause(rule);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  test("near miss: once the rule ends, the saved content must be resolved or reported", () => {
    const w = divergedContent();
    const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    saveC2(w);
    w.ledger.endCause(rule);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  test("near miss: a rule of another device or another folder does not explain it", () => {
    for (const [device, pathRule] of [
      [B, "notes/"],
      [A, "note/"],
    ] as const) {
      const w = divergedContent();
      w.ledger.recordSelectiveSyncRule({ device, pathRule });
      saveC2(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no item/);
    }
  });

  test("near miss: content other than what the user saved after the rule is not explained", () => {
    const w = divergedContent();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  // Seed 189 at 4 actions: the user saves a new file inside a folder the device itself excludes. The
  // device rightly sends nothing, keeps no binding and reports no item; the rule explains the file.
  const saveNewAtQ = (w: World, device = A, at = Q, hash = C2): void => {
    w.ledger.recordUserSave({
      device,
      path: at,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  };

  test("a rule in force explains a new file the user saved under it after it began, with no item", () => {
    const w = extraLocal();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    saveNewAtQ(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  // The device took the save in (a queue item of it reached its store) before the rule began.
  const recordNewAtQ = (w: World): void => {
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OQ"),
      contentHash: C2,
      target: { path: Q },
    });
  };

  test("near miss: a new file saved before the rule took effect is not explained by it", () => {
    const w = extraLocal();
    saveNewAtQ(w);
    recordNewAtQ(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
  });

  // Seeds 165 and 196: the device had not taken the save in when its rule began (down at the save,
  // or busy until a crash discarded the event), so it first decides the file under the rule and
  // sends nothing for it, exactly as for a file saved under the rule after it began.
  test("a rule in force explains a new file saved while the device was down, before its restart under the rule", () => {
    const w = extraLocal();
    w.ledger.recordDeviceCrash({ device: A });
    saveNewAtQ(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordDeviceRestart(A);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a rule in force explains a new file whose event a crash after the rule discarded", () => {
    const w = extraLocal();
    saveNewAtQ(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a new file the device recorded before the rule began is not explained by it", () => {
    const w = extraLocal();
    w.ledger.recordDeviceCrash({ device: A });
    saveNewAtQ(w);
    w.ledger.recordDeviceRestart(A);
    recordNewAtQ(w);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
  });

  test("near miss: once the rule ends, the new file must be synced or reported", () => {
    const w = extraLocal();
    const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    saveNewAtQ(w);
    w.ledger.endCause(rule);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
  });

  test("near miss: another device's rule, or a rule for another folder, does not explain a new file", () => {
    for (const [device, pathRule] of [
      [B, "notes/"],
      [A, "note/"],
    ] as const) {
      const w = extraLocal();
      w.ledger.recordSelectiveSyncRule({ device, pathRule });
      saveNewAtQ(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
    }
  });

  test("near miss: a new file under the rule is explained only by a save of its content there", () => {
    for (const [device, at, hash] of [
      [A, Q, C3],
      [A, P, C2],
      [B, Q, C2],
    ] as const) {
      const w = extraLocal();
      w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
      saveNewAtQ(w, device, at, hash);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
    }
  });

  // Owner decision H (2026-11-22): another device moves F into archive/, which A excludes. A moves
  // its local file there and ends the binding, recording an exclusion at the new path. Only a
  // missing file stays bound at its old path, with its missing item and the exclusion.
  const ARCHIVED = path("archive/a.md");
  function movedIntoExcludedOnA(item: { path?: VaultPath; file?: typeof F } = {}): World {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: ARCHIVED });
    w.state.server.plainFiles = w.state.server.plainFiles.filter((f) => f.path !== P);
    w.syncDevices();
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    w.dev(A).bindings = [{ file: F, path: P, baseHash: C1 }];
    w.dev(A).items.push({
      kind: "excluded",
      path: item.path ?? ARCHIVED,
      file: item.file ?? F,
      contentHash: null,
    });
    return w;
  }

  /** Decision H's end state on A: the file moved to archive/a.md, unbound, excluded there. */
  function leftOnA(hash: ContentHash = C1): World {
    const w = movedIntoExcludedOnA();
    w.dev(A).files = [{ path: ARCHIVED, contentHash: hash }];
    w.dev(A).bindings = [];
    return w;
  }

  test("decision H: a rule covering the excluded folder explains the moved file, unbound there", () => {
    const w = leftOnA();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("decision H: later content on either side of the excluded file is explained while the rule stands", () => {
    const edited = leftOnA();
    edited.commit({ op: "O3", rev: "R3", kind: "edit", hash: C2, path: ARCHIVED });
    edited.dev(B).files = [{ path: ARCHIVED, contentHash: C2 }];
    edited.dev(B).bindings = [{ file: F, path: ARCHIVED, baseHash: C2 }];
    edited.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertClean(checkInv1(edited.state, edited.ledger));
    const local = leftOnA(C3);
    local.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertClean(checkInv1(local.state, local.ledger));
  });

  test("near miss: the moved file still needs that device's rule in force", () => {
    const none = leftOnA();
    assertFinding(checkInv1(none.state, none.ledger), "INV-1", "device:unbound-live", /no select/);
    const other = leftOnA();
    other.ledger.recordSelectiveSyncRule({ device: B, pathRule: "archive/" });
    assertFinding(checkInv1(other.state, other.ledger), "INV-1", "device:unbound-live", /no sel/);
    const ended = leftOnA();
    ended.ledger.endCause(
      ended.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" }),
    );
    assertFinding(checkInv1(ended.state, ended.ledger), "INV-1", "device:unbound-live", /ended/);
  });

  test("near miss, decision H: a file kept bound at its old path with its local file there is reported", () => {
    const w = movedIntoExcludedOnA();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /not exempt/);
  });

  test("near miss, decision H: later content the device never applied at the old path is reported", () => {
    const w = movedIntoExcludedOnA();
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C2, path: ARCHIVED });
    w.dev(B).files = [{ path: ARCHIVED, contentHash: C2 }];
    w.dev(B).bindings = [{ file: F, path: ARCHIVED, baseHash: C2 }];
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /not exempt/);
  });

  /** Decision H's missing case on A: F vanished unobserved, so A keeps it missing at its old path. */
  function missingWhenMoved(): World {
    const w = movedIntoExcludedOnA();
    w.dev(A).files = [];
    w.dev(A).items.push({ kind: "missing", path: P, file: F, contentHash: null });
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    return w;
  }

  test("decision H, FR-119: a missing file stays at its old path, explained by its exclusion at the server's path", () => {
    const w = missingWhenMoved();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: the missing file's exclusion needs the rule, the same file, its server path and the missing item", () => {
    const none = missingWhenMoved();
    assertFinding(checkInv1(none.state, none.ledger), "INV-1", "device:path", /no selective-sync/);
    for (const item of [{ file: G }, { path: path("archive/z.md") }]) {
      const w = movedIntoExcludedOnA(item);
      w.dev(A).files = [];
      w.dev(A).items.push({ kind: "missing", path: P, file: F, contentHash: null });
      w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
      w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:path", /not exempt/);
    }
    const unreported = movedIntoExcludedOnA();
    unreported.dev(A).files = [];
    unreported.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
    assertFinding(checkInv1(unreported.state, unreported.ledger), "INV-1", "device:path", /not ex/);
  });

  // Seed 902 at 9 actions (decision H): A applied another device's move of a file into notes/, which
  // A excludes, so A moved its copy there and stopped syncing it. A restore then took the server's
  // file back out, and A fetched it at its new path. The copy A moved stays, unbound, where A put it.
  const pulledToQ = (w: World, device = A, hash = C2, fromPath = path("inbox.md")): void => {
    w.ledger.recordLocalMove({ device, fromPath, toPath: Q, contentHash: hash });
  };

  test("decision H: a rule in force explains the copy the device itself moved under it", () => {
    const w = extraLocal();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    pulledToQ(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a device move before the rule, by another device, of other content, from under the rule, or after the rule ends", () => {
    const cases: ((w: World) => void)[] = [
      (w) => {
        pulledToQ(w);
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
      },
      (w) => {
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        pulledToQ(w, B);
      },
      (w) => {
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        pulledToQ(w, A, C3);
      },
      (w) => {
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        pulledToQ(w, A, C2, path("notes/old.md"));
      },
      (w) => {
        const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        pulledToQ(w);
        w.ledger.endCause(rule);
      },
    ];
    for (const arrange of cases) {
      const w = extraLocal();
      arrange(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
    }
  });

  // Seed 170 at 20 actions: the user on A moves a file into the folder A excludes (SP-115). A sends
  // the move out of the synced set as a delete and keeps the file, unbound, where the user put it.
  const moveOutToQ = (w: World, device = A, hash = C2): void => {
    w.ledger.recordUserMove({
      device,
      fromPath: path("notes/old.md"),
      toPath: Q,
      leavesSyncedSet: true,
      localHash: hash,
    });
  };

  test("a rule in force explains a file the user moved under it after it began", () => {
    const w = extraLocal();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    moveOutToQ(w);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a move before the rule, by another device, of other content, or after the rule ends", () => {
    const cases: ((w: World) => void)[] = [
      (w) => {
        moveOutToQ(w);
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
      },
      (w) => {
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        moveOutToQ(w, B);
      },
      (w) => {
        w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        moveOutToQ(w, A, C3);
      },
      (w) => {
        const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
        moveOutToQ(w);
        w.ledger.endCause(rule);
      },
    ];
    for (const arrange of cases) {
      const w = extraLocal();
      arrange(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /no item/);
    }
  });

  // Seed 10 at 42 actions: the device edits a bound file inside a folder it just excluded. The edit
  // is rightly not sent, and the only exclusion at that path names another, deleted server file.
  test("a rule exempts an edit of a bound file at a path whose exclusion names another file", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "excluded", path: P, file: G, contentHash: null });
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: an exclusion of another file at another path does not explain the edit", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "excluded", path: Q, file: G, contentHash: null });
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /reports no item that could explain it/,
    );
  });

  test("near miss: an exclusion of another file at that path needs a rule still in force", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "excluded", path: P, file: G, contentHash: null });
    w.ledger.endCause(w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" }));
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:content", /has ended/);
  });

  test("near miss: a blocked item of another file at that path does not explain the edit", () => {
    const w = divergedContent();
    w.dev(A).items.push({ kind: "blocked", path: P, file: G, contentHash: null });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:content",
      /reports no item that could explain it/,
    );
  });
});

describe("INV-1 server plain files", () => {
  const setDisk = (w: World, hash: typeof C1): void => {
    w.state.server.plainFiles = [{ path: P, kind: "file", contentHash: hash }];
  };

  test("fails when the disk holds other content", () => {
    const w = new World();
    setDisk(w, C2);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /holds sha256:c2/);
  });

  test("fails when a live file is absent from the disk", () => {
    const w = new World();
    w.state.server.plainFiles = [];
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /holds nothing/);
  });

  test("fails when the disk holds a file the journal does not", () => {
    const w = new World();
    w.state.server.plainFiles.push({ path: Q, kind: "file", contentHash: C2 });
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /journal has no file/);
  });

  test("fails when the disk's file cannot be read", () => {
    const w = new World();
    w.state.server.plainFiles = [{ path: P, kind: "unreadable" }];
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /unreadable bytes/);
  });

  describe("a scripted plain-file failure", () => {
    const pendingEdit = (w: World, state: "pending" | "applied" = "pending"): void => {
      w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 200n });
      setDisk(w, C1);
      w.syncDevices();
      w.state.server.plainChanges.push({
        seq: 200n as Seq,
        ordinal: 1,
        action: "write",
        fromPath: null,
        toPath: P,
        contentHash: C2,
        state,
      });
    };

    test("is exempt while its change is still pending", () => {
      const w = new World();
      pendingEdit(w);
      w.ledger.recordPlainFailure({ path: P, seq: 200n as Seq });
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("near miss: a pending change the schedule did not script", () => {
      const w = new World();
      pendingEdit(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /not exempt/);
    });

    test("near miss: the change is no longer pending", () => {
      const w = new World();
      pendingEdit(w, "applied");
      w.ledger.recordPlainFailure({ path: P, seq: 200n as Seq });
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /not exempt/);
    });

    test("near miss: the failure was scripted for another sequence", () => {
      const w = new World();
      pendingEdit(w);
      w.ledger.recordPlainFailure({ path: P, seq: 150n as Seq });
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /not exempt/);
    });

    test("near miss: the failure was scripted for another path", () => {
      const w = new World();
      pendingEdit(w);
      w.ledger.recordPlainFailure({ path: Q, seq: 200n as Seq });
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /not exempt/);
    });

    test("near miss: the pending change would not produce the journal's content", () => {
      const w = new World();
      pendingEdit(w);
      const change = w.state.server.plainChanges[0];
      assert.ok(change);
      change.contentHash = C3;
      w.ledger.recordPlainFailure({ path: P, seq: 200n as Seq });
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /not exempt/);
    });

    test("a pending removal is exempt for a file the journal has deleted", () => {
      const w = new World();
      w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", seq: 200n });
      setDisk(w, C1);
      w.syncDevices();
      w.state.server.plainChanges.push({
        seq: 200n as Seq,
        ordinal: 1,
        action: "remove",
        fromPath: P,
        toPath: null,
        contentHash: null,
        state: "pending",
      });
      w.ledger.recordPlainFailure({ path: P, seq: 200n as Seq });
      assertClean(checkInv1(w.state, w.ledger));
    });
  });

  describe("a disk finding", () => {
    const heldFinding = (w: World, hash = C2): void => {
      setDisk(w, hash);
      w.state.server.diskFindings.push({
        path: P,
        category: "genuine-edit",
        contentHash: hash,
        state: "held",
      });
    };

    test("a held finding is exempt when the disk holds the recorded hash", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
      heldFinding(w);
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("a flagged finding is exempt when the disk holds the recorded hash", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
      heldFinding(w);
      const finding = w.state.server.diskFindings[0];
      assert.ok(finding);
      finding.state = "flagged";
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("near miss: the server's finding with no recorded cause", () => {
      const w = new World();
      heldFinding(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no disk change/);
    });

    test("near miss: the disk differs from what the ledger recorded", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
      heldFinding(w);
      setDisk(w, C3);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no longer holds/);
    });

    test("near miss: the finding records other content than the ledger", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C3 } });
      heldFinding(w);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /does not match/);
    });

    test("near miss: a finding that has been resolved", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "file", contentHash: C2 } });
      heldFinding(w);
      const finding = w.state.server.diskFindings[0];
      assert.ok(finding);
      finding.state = "resolved";
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no held or flagged/);
    });

    test("an unreadable file is exempt as recorded", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "unreadable" } });
      w.state.server.plainFiles = [{ path: P, kind: "unreadable" }];
      w.state.server.diskFindings.push({
        path: P,
        category: "unreadable",
        contentHash: null,
        state: "flagged",
      });
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("near miss: recorded as unreadable, but the disk holds a readable file", () => {
      const w = new World();
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "unreadable" } });
      setDisk(w, C2);
      w.state.server.diskFindings.push({
        path: P,
        category: "unreadable",
        contentHash: null,
        state: "flagged",
      });
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no longer holds/);
    });

    const missingFinding = (w: World): void => {
      w.ledger.recordDiskMutation({ path: P, disk: { kind: "absent" } });
      w.state.server.plainFiles = [];
      w.state.server.diskFindings.push({
        path: P,
        category: "missing",
        contentHash: null,
        state: "flagged",
      });
    };

    test("a missing finding is exempt while no later commit changes its path", () => {
      const w = new World();
      missingFinding(w);
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("a commit before the disappearance does not end the exemption", () => {
      const w = new World();
      w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
      w.syncDevices();
      missingFinding(w);
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("near miss: a later commit added a plain-file change for that path", () => {
      const w = new World();
      missingFinding(w);
      w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
      w.syncDevices();
      w.state.server.plainFiles = [];
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /later commit/);
    });

    test("a later commit on another path leaves the missing exemption in place", () => {
      const w = new World();
      missingFinding(w);
      w.commit({ op: "O2", rev: "R2", kind: "create", hash: C2, file: G, path: Q });
      w.syncDevices();
      w.state.server.plainFiles = [{ path: Q, kind: "file", contentHash: C2 }];
      assertClean(checkInv1(w.state, w.ledger));
    });

    test("near miss: a missing finding while the disk holds a file", () => {
      const w = new World();
      missingFinding(w);
      setDisk(w, C2);
      assertFinding(checkInv1(w.state, w.ledger), "INV-1", "plain-file", /no longer holds/);
    });
  });
});

describe("INV-2 acknowledged hashes", () => {
  const acked = (): World => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.syncDevices();
    return w;
  };

  test("passes when every acknowledged hash is reachable", () => {
    const w = acked();
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("passes when the hash is reachable only as history", () => {
    const w = acked();
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("fails when no retained revision names the hash, even if bytes remain", () => {
    const w = acked();
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    assertFinding(
      checkInv2(w.state, w.ledger),
      "INV-2",
      "acknowledged-hash",
      /no retained revision/,
    );
  });

  test("fails when the bytes are gone", () => {
    const w = acked();
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /stores no bytes/);
  });

  test("fails when the bytes cannot be read", () => {
    const w = acked();
    const blob = w.state.server.blobs.find((b) => b.contentHash === C2);
    assert.ok(blob);
    blob.readable = false;
    blob.bytesHash = null;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /cannot be read/);
  });

  test("fails when the bytes do not match the hash", () => {
    const w = acked();
    const blob = w.state.server.blobs.find((b) => b.contentHash === C2);
    assert.ok(blob);
    blob.bytesHash = C3;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /hash to sha256:c3/);
  });

  test("fails when a merge's device version, also made durable, is lost", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "merge",
      file: F,
      path: null,
      base: R1,
      contentHash: C2,
      deviceVersionHash: C3,
    });
    w.acknowledge(A, "O2", "merged", rev("R3"), C2, { deviceVersionHash: C3 });
    w.commit({ op: "O2", rev: "R3", kind: "merge", hash: C2 });
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /sha256:c3/);
  });

  test("a non-acknowledging outcome creates no obligation", () => {
    const w = new World();
    w.acknowledge(A, "O2", "stale", rev("R1"), C3);
    assertClean(checkInv2(w.state, w.ledger));
  });
});

describe("INV-2 after a rollback", () => {
  /** C2 was acknowledged, then a rollback removed it while device A still held it. */
  const rolledBack = (
    holder: { path: typeof P | null; inQueue: boolean } = { path: P, inQueue: false },
  ): World => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [{ contentHash: C2, holders: [{ device: A, ...holder }] }],
      removedUndoPoints: [],
    });
    w.state.quiescent = false;
    return w;
  };
  const restore = (w: World): void => {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O9"),
      kind: "reconcile-offer",
      file: null,
      path: Q,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
  };
  const overwrite = (w: World): void => {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  };

  test("mid-run, a holder that has not reconciled yet is not a failure", () => {
    const w = rolledBack();
    assertClean(checkInv2(w.state, w.ledger));
  });

  /** The rollback takes R2 while its result is still on its way to device A (seed 437). */
  const resultAfterRollback = (removed: readonly string[]): World => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    w.ledger.recordRollback({
      removedRevisions: removed.map(rev),
      removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
      removedUndoPoints: [],
    });
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    w.state.quiescent = false;
    return w;
  };

  test("a result that arrives after the rollback took its revision is judged by the rollback rules", () => {
    const w = resultAfterRollback(["R2"]);
    assertClean(checkInv2(w.state, w.ledger));
    w.ledger.recordReconcileFinished(A);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: a result naming a revision the earlier rollback did not take is still an acknowledged hash", () => {
    const w = resultAfterRollback([]);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /sha256:c2/);
  });

  test("fails once a remaining holder has finished a reconcile", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("passes once a holder's reconcile made the hash reachable again", () => {
    const w = rolledBack();
    restore(w);
    w.ledger.recordReconcileFinished(A);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("fails at quiescence if a holder remains, with or without a reconcile", () => {
    const w = rolledBack();
    w.state.quiescent = true;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /not reachable/);
  });

  test("a rollback with no holder leaves nothing to recover", () => {
    const w = new World();
    w.ledger.recordRollback({
      removedRevisions: [],
      removedHashes: [{ contentHash: C2, holders: [] }],
      removedUndoPoints: [],
    });
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("exemption: the user overwrote the content before offering it", () => {
    const w = rolledBack();
    overwrite(w);
    w.state.quiescent = true;
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("exemption: the user deleted the content before offering it", () => {
    const w = rolledBack();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.state.quiescent = true;
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("exemption: a fault destroyed the store of a holder with only a queue copy", () => {
    const w = rolledBack({ path: null, inQueue: true });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [],
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.state.quiescent = true;
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("near miss: destroying the store does not release a holder whose file survives", () => {
    const w = rolledBack({ path: P, inQueue: true });
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C2 }],
      storeHashes: [C2],
      serverDurableHashes: [],
    });
    w.state.quiescent = true;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: overwriting the file does not release a queued copy", () => {
    const w = rolledBack({ path: P, inQueue: true });
    overwrite(w);
    w.state.quiescent = true;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: an overwrite after the device offered the content does not release it", () => {
    const w = rolledBack();
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OFFER"),
      kind: "reconcile-offer",
      file: null,
      path: P,
      base: null,
      contentHash: C2,
    });
    overwrite(w);
    w.state.quiescent = true;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: an overwrite after a reconcile that never offered it does not release it", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    overwrite(w);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: another device's overwrite does not release this holder", () => {
    const w = rolledBack();
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.state.quiescent = true;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);
  });

  test("near miss: a hash acknowledged again after the rollback must be reachable at once", () => {
    const w = rolledBack();
    w.acknowledge(A, "O5", "committed", rev("R5"), C2);
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /is lost/);
  });

  test("near miss: a rollback that did not list the hash excuses nothing", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    w.ledger.recordRollback({ removedRevisions: [], removedHashes: [], removedUndoPoints: [] });
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "acknowledged-hash", /is lost/);
  });
});

describe("INV-2 undo points", () => {
  const withUndoPoint = (): World => {
    const w = new World();
    w.ledger.recordUndoPointCreated({ undoPoint: "U1", neededRevisions: [R1] });
    return w;
  };

  test("passes while every needed revision is readable", () => {
    const w = withUndoPoint();
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("fails when a needed revision is gone", () => {
    const w = withUndoPoint();
    w.state.server.revisions = [];
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "undo-point", /U1 needs revision R1/);
  });

  test("fails when a needed revision's bytes cannot be read", () => {
    const w = withUndoPoint();
    const blob = w.state.server.blobs[0];
    assert.ok(blob);
    blob.readable = false;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "undo-point", /cannot be read/);
  });

  test("an undo point the owner deleted protects nothing", () => {
    const w = withUndoPoint();
    w.ledger.recordOwnerAction({ action: "delete-undo-point", target: "U1" });
    w.ledger.recordUndoPointDeleted("U1");
    w.state.server.revisions = [];
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("an undo point a rollback removed protects nothing", () => {
    const w = withUndoPoint();
    w.ledger.recordRollback({
      removedRevisions: [],
      removedHashes: [],
      removedUndoPoints: ["U1"],
    });
    w.state.server.revisions = [];
    assertClean(checkInv2(w.state, w.ledger));
  });
});

describe("INV-10 diverged versions", () => {
  const diverged = (): World => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.diverged(A, C2, "stale");
    return w;
  };

  test("passes when the version is reachable on the server", () => {
    const w = diverged();
    w.sendConflictCopy(A, "O2", C2, R1);
    w.commit({ op: "O2", rev: "R2", kind: "conflict-copy", hash: C2, file: G, path: Q });
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("fails when the version is nowhere", () => {
    const w = diverged();
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /sha256:c2.*stale/);
  });

  test("is not judged before quiescence", () => {
    const w = diverged();
    w.state.quiescent = false;
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("exemption: a held item the ledger can confirm counts as reachable", () => {
    const w = diverged();
    w.heldItem(A, "O2", P, C2);
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("near miss: the device claims a held item with no held-local outcome", () => {
    const w = diverged();
    w.dev(A).files.push({ path: Q, contentHash: C2 });
    w.dev(A).items.push({ kind: "held", path: Q, file: null, contentHash: C2 });
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("near miss: the held outcome stands but the file is gone", () => {
    const w = diverged();
    w.heldItem(A, "O2", Q, C2);
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== Q);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("near miss: the held outcome belongs to an earlier epoch", () => {
    const w = diverged();
    w.heldItem(A, "O2", Q, C2);
    w.state.server.currentEpoch = E2;
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });

  test("near miss: another device's held item does not count", () => {
    const w = diverged();
    w.heldItem(B, "O2", Q, C2);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });
});

describe("INV-10 confirmed removals", () => {
  /** A held C2 that device A removed with a confirmation pinned until 5000 ms. */
  const removed = (): World => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "conflict-copy", hash: C2, file: G, path: Q });
    w.syncDevices();
    w.heldItem(A, "O3", path("held.md"), C2);
    w.confirmRemoval(A, path("held.md"), C2);
    w.removal(A, path("held.md"), C2);
    return w;
  };

  test("passes while the bytes stay readable through the pinned window", () => {
    const w = removed();
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("fails when the server's bytes were unreadable at the removal", () => {
    const w = removed();
    const removal = w.dev(A).removals[0];
    assert.ok(removal);
    removal.serverBytes = { contentHash: C2, readable: false, bytesHash: null };
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "removal-unreadable", /cannot be read/);
  });

  test("fails when the server had no bytes at the removal", () => {
    const w = removed();
    const removal = w.dev(A).removals[0];
    assert.ok(removal);
    removal.serverBytes = null;
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "removal-unreadable", /stores no bytes/);
  });

  test("fails when the bytes vanish inside the pinned window", () => {
    const w = removed();
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "pinned-window", /until 5000/);
  });

  test("fails when the history entry vanishes inside the pinned window", () => {
    const w = removed();
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "pinned-window", /no retained revision/);
  });

  test("exemption: retention may remove the bytes once the pinned window has ended", () => {
    const w = removed();
    w.state.nowMs = 5000;
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    assertClean(checkInv10(w.state, w.ledger));
  });

  test("near miss: one millisecond before the window ends the bytes must still be there", () => {
    const w = removed();
    w.state.nowMs = 4999;
    w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "pinned-window", /stores no bytes/);
  });
});

describe("INV-1 and INV-10 causes are matched exactly", () => {
  test("near miss: an exclusion rule must cover the reported item's own path", () => {
    const w = absentOnA();
    w.dev(A).items.push({
      kind: "excluded",
      path: path("other/x.md"),
      file: F,
      contentHash: null,
    });
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-live",
      /no selective-sync/,
    );
  });

  test("another device's acknowledgement does not end this device's blocked cause", () => {
    const w = extraLocal();
    w.dev(A).items.push({ kind: "blocked", path: Q, file: null, contentHash: C2 });
    w.decide(A, "O2", "create", "path-collision", { file: null, path: Q, hash: C2 });
    w.decide(B, "O3", "create", "committed", { file: null, path: Q, hash: C2 });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: a diverged version on a file the device reports as blocked is not held", () => {
    const w = new World();
    w.diverged(A, C2, "conflict");
    w.decide(A, "O2", "reconcile-offer", "held-local", { file: null, path: Q, hash: C2 });
    w.dev(A).files.push({ path: Q, contentHash: C2 });
    w.dev(A).items.push({ kind: "blocked", path: Q, file: null, contentHash: C2 });
    assertFinding(checkInv10(w.state, w.ledger), "INV-10", "diverged-version", /neither reachable/);
  });
});

describe("INV-1: a held file whose target a kept file occupies reports its own item (rule 2a)", () => {
  // Owner decision of 2026-11-22. A moved F onto Q and the server refused it as `path-collision`,
  // so A keeps F at Q (FR-044). The server then moved G, which A holds at G_OLD, to Q. A leaves G at
  // G_OLD and reports a blocked item for G there that names Q as its occupied target.
  const G_OLD = path("notes/c.md");
  const ELSEWHERE = path("notes/r.md");

  const occupied = (
    options: { item?: { path: VaultPath; targetPath: VaultPath | null } | null } = {},
  ): World => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
    w.syncDevices();
    w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: Q });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "move",
      file: F,
      path: Q,
      base: R1,
      contentHash: null,
    });
    w.decide(A, "O2", "move", "path-collision", { file: null, path: null });
    w.syncDevices();
    w.dev(A).files = [
      { path: Q, contentHash: C1 },
      { path: G_OLD, contentHash: C2 },
    ];
    w.dev(A).bindings = [
      { file: F, path: Q, baseHash: C1 },
      { file: G, path: G_OLD, baseHash: C2 },
    ];
    w.dev(A).items.push({ kind: "blocked", path: Q, file: F, contentHash: null, targetPath: null });
    const item = options.item === undefined ? { path: G_OLD, targetPath: Q } : options.item;
    if (item !== null) {
      w.dev(A).items.push({ kind: "blocked", file: G, contentHash: null, ...item });
    }
    return w;
  };
  const onA = (w: World) =>
    checkInv1(w.state, w.ledger).filter((f) => f.message.startsWith("device A"));

  test("the waiting file's own item, explained by the refusal at its target, exempts it", () => {
    assertClean(onA(occupied()));
  });

  test("near miss: with no item of its own, the waiting file is not exempt", () => {
    assertFinding(onA(occupied({ item: null })), "INV-1", "device:path", /file G is at notes\/c/);
  });

  test("near miss: an item that names no occupied target has no recorded cause", () => {
    const w = occupied({ item: { path: G_OLD, targetPath: null } });
    assertFinding(onA(w), "INV-1", "device:path", /no path outcome/);
  });

  test("near miss: an item naming a target no refusal holds is not exempt", () => {
    const w = occupied({ item: { path: G_OLD, targetPath: ELSEWHERE } });
    assertFinding(onA(w), "INV-1", "device:path", /file G is at notes\/c/);
  });

  test("near miss: once the server moved the waiting file elsewhere, the target no longer explains it", () => {
    const w = occupied();
    w.commit({ op: "OGR", rev: "RGR", kind: "move", hash: C2, file: G, path: ELSEWHERE });
    assertFinding(onA(w), "INV-1", "device:path", /file G is at notes\/c/);
  });

  test("near miss: once the refused file's fix is acknowledged, the waiting file is not exempt", () => {
    const w = occupied();
    w.decide(A, "O3", "move", "committed", { file: F, path: P });
    assertFinding(
      onA(w).filter((f) => f.message.includes("file G")),
      "INV-1",
      "device:path",
      /file G is at notes\/c.*recorded cause has ended/,
    );
  });

  test("near miss: with no local file kept at the target, nothing occupies it", () => {
    const w = occupied();
    w.dev(A).files = w.dev(A).files.filter((f) => f.path !== Q);
    const findings = onA(w).filter((f) => f.message.includes("file G"));
    assertFinding(findings, "INV-1", "device:path", /file G is at notes\/c/);
  });

  test("near miss: the item never explains an unbound local file at its path", () => {
    const w = occupied();
    const D_MD = path("notes/d.md");
    w.dev(A).bindings = w.dev(A).bindings.map((b) => (b.file === G ? { ...b, path: D_MD } : b));
    w.dev(A).files.push({ path: D_MD, contentHash: C2 });
    const findings = onA(w);
    assertFinding(findings, "INV-1", "device:unbound-local", /local file notes\/c\.md/);
  });

  // The server then creates H at G_OLD. A has never held H, and G's stale copy holds G_OLD, so G is
  // the occupying file and its item stands for H too (rule 2a, phase 6 M5).
  const H = file("H");
  const withH = (item?: { path: VaultPath; targetPath: VaultPath | null } | null): World => {
    const w = occupied(item === undefined ? {} : { item });
    w.commit({ op: "OH", rev: "RH", kind: "create", hash: C3, file: H, path: G_OLD });
    w.dev(A).bindings.push({ file: H, path: G_OLD, baseHash: C3, unheld: true });
    return w;
  };

  test("a file never held that waits for the item's path is explained through the item", () => {
    assertClean(onA(withH()));
  });

  test("near miss: a file never held waiting behind an item with no recorded cause is not exempt", () => {
    const w = withH({ path: G_OLD, targetPath: null });
    const findings = onA(w).filter((f) => f.message.includes("file H"));
    assertFinding(findings, "INV-1", "device:content", /file H holds/);
  });

  test("near miss: a refused file the device no longer keeps bound at the target occupies nothing", () => {
    const w = occupied();
    w.dev(A).bindings = w
      .dev(A)
      .bindings.map((b) => (b.file === F ? { ...b, path: path("notes/d.md") } : b));
    const findings = onA(w).filter((f) => f.message.includes("file G"));
    assertFinding(findings, "INV-1", "device:path", /file G is at notes\/c/);
  });

  test("a refused create kept at the target, with no file of its own, occupies it", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
    w.syncDevices();
    w.commit({ op: "OGM", rev: "RGM", kind: "move", hash: C2, file: G, path: Q });
    w.syncDevices();
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "create",
      file: null,
      path: Q,
      base: null,
      contentHash: C3,
    });
    w.decide(A, "O2", "create", "path-collision", { file: null, path: Q, hash: C3 });
    w.dev(A).files = [
      { path: P, contentHash: C1 },
      { path: Q, contentHash: C3 },
      { path: G_OLD, contentHash: C2 },
    ];
    w.dev(A).bindings = [
      { file: F, path: P, baseHash: C1 },
      { file: G, path: G_OLD, baseHash: C2 },
    ];
    w.dev(A).items.push({
      kind: "blocked",
      path: Q,
      file: null,
      contentHash: C3,
      targetPath: null,
    });
    w.dev(A).items.push({
      kind: "blocked",
      path: G_OLD,
      file: G,
      contentHash: null,
      targetPath: Q,
    });
    assertClean(onA(w));
  });
});

describe("INV-1 local obstacles judged from the device's disk (FR-049)", () => {
  const PROJECTS = path("projects");
  const PROJECTS_X = path("projects/x.md");

  /**
   * The server has G live at `serverPath`, and A's disk has its own unsynced file at `localPath`,
   * which the server refused, so a path outcome explains that local file. A reports G blocked.
   */
  function obstructed(serverPath: VaultPath, localPath: VaultPath): World {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "create", hash: C2, file: G, path: serverPath });
    w.syncDevices();
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== serverPath);
    a.bindings = a.bindings.filter((b) => b.file !== G);
    a.files.push({ path: localPath, contentHash: C3 });
    a.items.push({ kind: "blocked", path: localPath, file: null, contentHash: C3 });
    w.decide(A, "O3", "create", "path-rejected", { file: null, path: localPath, hash: C3 });
    a.items.push({ kind: "blocked", path: serverPath, file: G, contentHash: null });
    return w;
  }

  test("a local file at an ancestor of the server file's path exempts its blocked item", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a local file under the server file's path exempts its blocked item", () => {
    const w = obstructed(PROJECTS, PROJECTS_X);
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("a binding that never held the file is exempt while the obstacle stands", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    w.dev(A).bindings.push({ file: G, path: PROJECTS_X, baseHash: C2, unheld: true });
    assertClean(checkInv1(w.state, w.ledger));
  });

  test("near miss: with no obstacle file on the disk, the item is still reported", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== PROJECTS);
    a.items = a.items.filter((item) => item.path !== PROJECTS);
    assertFinding(
      checkInv1(w.state, w.ledger),
      "INV-1",
      "device:unbound-live",
      /blocked: the ledger records no path outcome, not-representable outcome, local obstacle/,
    );
  });

  test("near miss: the cause ends once the obstacle is moved away", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    const local = w.dev(A).files.find((f) => f.path === PROJECTS);
    assert.ok(local);
    local.path = path("projects.md");
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /local obstacle/);
  });

  test("near miss: a file at a sibling path with a shared prefix is no obstacle", () => {
    const w = obstructed(PROJECTS_X, path("proj"));
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /local obstacle/);
  });

  test("near miss: a file at the very path is no obstacle of this kind", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    const local = w.dev(A).files.find((f) => f.path === PROJECTS);
    assert.ok(local);
    local.path = PROJECTS_X;
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /local obstacle/);
  });

  test("near miss: an item at another path than the server's is still reported", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    const item = w.dev(A).items.find((i) => i.file === G);
    assert.ok(item);
    item.path = path("projects/y.md");
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-live", /local obstacle/);
  });

  test("near miss: the obstacle file keeps its own duty when nothing explains it", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    const a = w.dev(A);
    a.items = a.items.filter((item) => item.path !== PROJECTS);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:unbound-local", /projects/);
  });

  test("near miss: an obstacle on another device exempts nothing", () => {
    const w = obstructed(PROJECTS_X, PROJECTS);
    const a = w.dev(A);
    a.files = a.files.filter((f) => f.path !== PROJECTS);
    a.items = a.items.filter((item) => item.path !== PROJECTS);
    w.dev(B).files.push({ path: PROJECTS, contentHash: C3 });
    w.dev(B).items.push({ kind: "blocked", path: PROJECTS, file: null, contentHash: C3 });
    w.decide(B, "O4", "create", "path-rejected", { file: null, path: PROJECTS, hash: C3 });
    const findings = checkInv1(w.state, w.ledger);
    assertFinding(findings, "INV-1", "device:unbound-live", /device A.*local obstacle/);
  });
});
