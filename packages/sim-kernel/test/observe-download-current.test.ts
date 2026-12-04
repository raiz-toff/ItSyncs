/**
 * A download that asks for a file's current revision is a delivery (seed 560, mixed, full length;
 * seed 61 at 20 actions). A binding that needs its file's current content sends a `download` naming
 * the file with `current: true`, and the answer says which revision is current and where the server
 * has the file (FR-049). The device writes the bytes it was given as that revision, so they are the
 * file's applied content exactly as a pulled entry's bytes are: a later user save over them
 * continues that file, and the device's edit, move and delete of it trace to the user.
 *
 * The delivery is recorded only for an answer handed to the device's own machine, for the file the
 * request named on the wire, and only when the true store has that revision of that file at that
 * path. A download of bytes by hash, an answer that never reached the device, and bytes a device
 * wrote with no delivery behind them stay the machine's.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import type { DriverObserver } from "#src/driver.js";
import { LedgerObserver } from "#src/observe.js";
import { runSeedOnce } from "#src/run-seed.js";
import { newDeviceDisk, newServerDisk } from "#src/truth.js";
import { A, B, C1, C2, E1, F, file, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const G = file("G");
const R2 = rev("R2");

/** B's edit to C2 is committed as R2 of F at P, and A has not pulled it. */
function world(): { w: World; hook: DriverObserver } {
  const w = new World();
  w.edit(B, "OB", "R2", C2, R1, C1);
  const deviceDisk = newDeviceDisk();
  const hook: DriverObserver = new LedgerObserver({
    ledger: w.ledger,
    serverDisk: newServerDisk(E1),
    deviceDisk: () => deviceDisk,
    deviceOfConnection: () => A,
    changed: () => {},
    oracle: new ScriptedMergePolicy(),
  });
  return { w, hook };
}

const download = (source: unknown) =>
  ({ kind: "download", source, offset: 0, length: 64 }) as never;

function answer(
  hash: ContentHash,
  current?: { revision: RevisionId; path: VaultPath; state?: "live" | "deleted" },
) {
  return {
    kind: "download",
    hash,
    offset: 0,
    totalSize: 2,
    bytes: "",
    ...(current === undefined
      ? {}
      : {
          current: {
            revision: { revision: current.revision, epoch: E1 },
            path: current.path,
            state: current.state ?? "live",
          },
        }),
  } as never;
}

const CURRENT = { file: F, current: true };

/** The device writes `hash` at `at`: whose bytes the ledger takes them for. */
function written(w: World, device: DeviceId, at: VaultPath, hash: ContentHash) {
  const ref = w.ledger.recordLocalWrite({ device, path: at, contentHash: hash });
  const version = w.ledger.identity.version(ref.version);
  const logical = w.ledger.identity.canonical(ref.logical);
  return { origin: version?.origin, file: w.ledger.identity.fileOf(logical) };
}

describe("a download of a file's current revision is a delivery of that revision", () => {
  test("seed 560 shape: the bytes the device then writes are the file's applied content", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(A, download(CURRENT), answer(C2, { revision: R2, path: P }));
    assert.deepEqual(written(w, A, P, C2), { origin: "applied", file: F });
  });

  test("seed 61 at 20 actions: device A's write after such a download is applied content", () => {
    const { run, report } = runSeedOnce({ seed: 61, profile: "mixed" }, { maxActions: 20 });
    assert.equal(report.result.status, "passed");
    const { identity } = run.ledger;
    const held = identity.occupant("A", Q);
    assert.ok(held !== null, "A holds notes/b.md");
    assert.equal(identity.version(held.version)?.origin, "applied");
  });
});

describe("what records no delivery", () => {
  test("a download of bytes by hash carries no current revision", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(A, download({ hash: C2 }), answer(C2));
    assert.equal(written(w, A, P, C2).origin, "machine");
  });

  test("a download by revision carries none either", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(A, download({ revision: { revision: R2, epoch: E1 } }), answer(C2));
    assert.equal(written(w, A, P, C2).origin, "machine");
  });

  test("an answer stating a current revision to a request that named no file", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(A, download({ hash: C2 }), answer(C2, { revision: R2, path: P }));
    assert.equal(written(w, A, P, C2).origin, "machine");
  });

  test("an answer the device was never handed: dropped on the wire, or the device crashed", () => {
    const { w } = world();
    assert.equal(written(w, A, P, C2).origin, "machine");
  });

  test("an answer handed to another device", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(B, download(CURRENT), answer(C2, { revision: R2, path: P }));
    assert.equal(written(w, A, P, C2).origin, "machine");
  });

  test("a current revision the true store does not have for the file the request named", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(
      A,
      download({ file: G, current: true }),
      answer(C2, { revision: R2, path: P }),
    );
    assert.equal(written(w, A, P, C2).origin, "machine");
  });

  test("a current revision at another path than the true store has it at", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(A, download(CURRENT), answer(C2, { revision: R2, path: Q }));
    assert.equal(written(w, A, Q, C2).origin, "machine");
  });

  test("other bytes than the current revision holds", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(A, download(CURRENT), answer(C2, { revision: R2, path: P }));
    assert.equal(written(w, A, P, C1).origin, "machine");
  });

  test("another kind of transfer", () => {
    const { w, hook } = world();
    hook.transferDelivered?.(
      A,
      { kind: "upload-status", hash: C2 } as never,
      { kind: "upload-status", state: "complete", receivedChunks: [] } as never,
    );
    assert.equal(written(w, A, P, C2).origin, "machine");
  });
});
