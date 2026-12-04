/**
 * INV-1, checker audit D finding 2, with FR-041 and FR-044 (seeds 1122, 1420, 2380, 2529). The user
 * moved F from P to Q on A behind a queued edit. The server had deleted F, so it answered the edit
 * `revived` at R, and A moved the local file from Q to R as that answer says (decision of
 * 2026-11-30), while the user's move to Q was still queued. The server then refused that move. The
 * refusal leaves the local file untouched, so F stays bound at R with its item: nothing is reported.
 *
 * Still reported: no such answer; an answer naming another path; the device's move made after the
 * refusal; the file moved from another path than the refused one; the user having moved the file on.
 */
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  F,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const R = path("notes/r.md");
const S = path("notes/s.md");
/** Where the server holds F in the end. */
const T = path("notes/t.md");

interface Options {
  readonly outcome?: "revived" | "committed";
  readonly revivedAt?: VaultPath;
  readonly late?: boolean;
  readonly movedFrom?: VaultPath;
  readonly movedOn?: boolean;
  /** The user's later delete at R: never taken in, taken in, or none. */
  readonly deleted?: "unobserved" | "observed" | null;
}

function refuse(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: F,
    path: Q,
    base: rev("RV"),
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
}

function world(options: Options = {}): World {
  const {
    outcome = "revived",
    revivedAt = R,
    late = false,
    movedFrom = Q,
    movedOn = false,
    deleted = null,
  } = options;
  const w = new World();
  w.userEdit(A, "OE", C2, R1, C1);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  w.commit({ op: "OX", rev: "RX", kind: "delete", hash: C1, state: "deleted" });
  w.commit({ op: "OE", rev: "RV", kind: "revival", hash: C2, path: revivedAt });
  w.decide(A, "OE", "edit", outcome, { base: R1, hash: C2, revisions: [rev("RV")] });
  w.acknowledge(A, "OE", outcome, rev("RV"), C2);
  const follow = () => {
    if (movedFrom !== Q) {
      w.ledger.recordUserMove({
        device: A,
        fromPath: Q,
        toPath: movedFrom,
        leavesSyncedSet: false,
      });
    }
    w.ledger.recordLocalMove({ device: A, fromPath: movedFrom, toPath: R, contentHash: C2 });
  };
  if (!late) follow();
  refuse(w);
  if (late) follow();
  if (movedOn) {
    w.ledger.recordUserMove({ device: A, fromPath: R, toPath: S, leavesSyncedSet: false });
    w.ledger.recordLocalWrite({ device: A, path: R, contentHash: C2 });
  }
  if (deleted !== null) {
    if (deleted === "unobserved") {
      w.ledger.recordDeviceCrash({ device: A });
      w.ledger.judgeUnobserved(A);
    }
    w.ledger.recordUserDelete({ device: A, path: R, localHash: C2 });
    if (deleted === "unobserved") {
      w.ledger.recordDeviceRestart(A);
      w.ledger.judgeUnobserved(A);
    }
  }
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C2, path: T });
  const a = w.dev(A);
  a.files = deleted === null ? [{ path: R, contentHash: C2 }] : [];
  a.bindings = [{ file: F, path: R, baseHash: C2 }];
  a.items.push({ kind: "blocked", path: R, file: F, contentHash: null, targetPath: null });
  if (deleted !== null) a.items.push({ kind: "missing", path: R, file: F, contentHash: null });
  return w;
}

const pathFindings = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.clause === "device:path",
  );

const reported = (w: World) =>
  assertFinding(pathFindings(w), "INV-1", "device:path", /file F is at/);

describe("INV-1: a refused file the device had moved away as a revival told it to (FR-041, FR-044)", () => {
  test("the device moved the file to the revival's path before the user's move was refused", () => {
    assertClean(pathFindings(world()));
  });

  test("seed 2529: the same, and the user deleted the file there while the device was down", () => {
    assertClean(pathFindings(world({ deleted: "unobserved" })));
  });

  test("near miss: the edit was not answered revived", () => {
    reported(world({ outcome: "committed" }));
  });

  test("near miss: the revival names another path", () => {
    reported(world({ revivedAt: S }));
  });

  test("near miss: the device moved the file after the refusal", () => {
    reported(world({ late: true }));
  });

  test("near miss: the file came from another path than the refused one", () => {
    reported(world({ movedFrom: S }));
  });

  test("near miss: the user moved the file on", () => {
    reported(world({ movedOn: true }));
  });

  test("near miss: the device took the user's delete at the path in", () => {
    reported(world({ deleted: "observed" }));
  });
});
