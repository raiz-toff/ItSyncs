/**
 * INV-1, checker audit D finding 1, with Table O (seeds 2615 and 2713 at full length). The user
 * deletes F on A, A sends the delete, and the server answers `delete-stale`: another device had
 * edited F before the user's delete, and A had not pulled that yet. F lives on and A, holding none of
 * it, waits to place it behind another file's refused move onto P. A owes no delete of F, though no
 * revision of F was committed after the user's delete.
 *
 * Still reported: no delete of F was sent; it was sent and not answered; it was sent before the
 * user's last delete; it named another file; the server answered it stale though its base was F's
 * newest revision.
 */
import { describe, test } from "node:test";
import type { FileId, RevisionId } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const G_OLD = path("notes/g-old.md");

interface Options {
  /** The file A's delete names, or null when A sends none. */
  readonly sent?: FileId | null;
  readonly answered?: boolean;
  readonly base?: RevisionId;
  /** The user deletes F's local file again after A sent the delete. */
  readonly again?: boolean;
}

function waiting(options: Options = {}): World {
  const { sent = F, answered = true, base = R1, again = false } = options;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: G_OLD, contentHash: C2 });
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  if (sent !== null) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD"),
      kind: "delete",
      file: sent,
      path: null,
      base,
      contentHash: null,
    });
    if (answered) w.decide(A, "OD", "delete", "delete-stale", { base, file: sent });
  }
  if (again) {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  }
  w.ledger.recordUserMove({ device: A, fromPath: G_OLD, toPath: P, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: P,
    base: rev("RG"),
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: C2 }];
  a.bindings = [
    { file: G, path: P, baseHash: C2 },
    { file: F, path: P, baseHash: C3, unheld: true },
  ];
  a.items.push({ kind: "blocked", path: P, file: G, contentHash: null, targetPath: null });
  return w;
}

const ofF = (w: World) =>
  checkInv1(w.state, w.ledger).filter(
    (f) => f.message.startsWith("device A") && f.message.includes("file F"),
  );

const reported = (w: World) => assertFinding(ofF(w), "INV-1", "device:content", /file F holds/);

describe("INV-1: a file whose delete came back stale waits for a refused file's path (Table O)", () => {
  test("the sent delete was answered delete-stale: F is one the device waits to place", () => {
    assertClean(ofF(waiting()));
  });

  test("near miss: no delete of F was sent", () => {
    reported(waiting({ sent: null }));
  });

  test("near miss: the delete has no answer", () => {
    reported(waiting({ answered: false }));
  });

  test("near miss: the stale delete named another file", () => {
    reported(waiting({ sent: G }));
  });

  test("near miss: the answer says stale, but the delete's base was F's newest revision", () => {
    reported(waiting({ base: rev("R2") }));
  });

  test("near miss: the user deleted F again after the stale delete was sent", () => {
    reported(waiting({ again: true }));
  });
});
