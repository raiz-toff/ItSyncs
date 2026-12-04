/**
 * Decision AU of 2026-11-26 where the path first held a file the user moved away unobserved
 * (FR-119, decisions F, X and AU; seed 1802 at 223 actions, device C).
 *
 * A user's own file X, which has no server file, stands at Q on A, and the user moves it away. (In
 * the seed that move was made while C was down; here A takes it in, recording X as a create at its
 * new path, so that decision F does not make the later save at Q continue X: the rule under test
 * is AU's, not F's.) Later the server creates G at Q; A pulls it and writes G
 * there. The web deletes G; A pulls the delete, removes G's local file, and crashes before the
 * commit that ends G's binding is durable. While A is down the user saves a new file at Q. After
 * the restart A still binds Q to G, finds bytes there and records them as an edit of G (decision
 * AU, data-model 3.6: a removal that stops on a failed expectation records the differing content
 * as an edit of the bound file).
 *
 * A file a machine put at a path and took away again changes nothing of what the user left there
 * (decisions F and X: `coverBefore`, `machineTook`), so after G's removal the path is vacated by X
 * again, not by G. Decision AU asks what left the path last before the save, and must still see
 * that the machine's removal of G is what emptied it. Nothing else may have stood there between
 * that removal and the save.
 *
 * Near misses that still report: the same save made while the device runs, and a machine's later
 * write and removal of another file at Q between G's removal and the save.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, Seq } from "@obsidockd/protocol";
import { A, C2, C3, C4, E1, file, h, op, path, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/q.md");
const AWAY = path("archive/x.md");
const G = file("G");
const H = file("H");
const C5 = h("c5");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

let seq = 500n;
function deliver(w: World, kind: "create" | "delete", target: typeof G, revName: string): void {
  seq += 1n;
  w.ledger.recordEntryDelivered({
    device: A,
    epoch: E1,
    seq: seq as Seq,
    kind,
    file: target,
    revision: rev(revName),
    path: Q,
  });
  if (kind === "create") {
    w.ledger.recordDelivery({ device: A, file: target, revision: rev(revName), path: Q });
  }
}

/** X, a file of the user's with no server file, stands at Q, and the user moves it away. */
function userFileLeftQ(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: AWAY, leavesSyncedSet: false });
  w.ledger.recordVaultRead({ device: A, path: AWAY, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OX"),
    contentHash: C3,
    target: { path: AWAY },
  });
}

/** The server creates `target` at Q, A writes it there; the web deletes it and A removes it. */
function machinePutsAndTakes(w: World, target: typeof G, hash: ContentHash, name: string): void {
  w.commit({
    op: `O-${name}`,
    rev: `R${name}`,
    kind: "create",
    hash,
    file: target,
    path: Q,
    origin: "web",
  });
  deliver(w, "create", target, `R${name}`);
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: hash });
  w.commit({
    op: `O-${name}-del`,
    rev: `R${name}D`,
    kind: "delete",
    hash,
    file: target,
    path: Q,
    state: "deleted",
    origin: "web",
  });
  deliver(w, "delete", target, `R${name}D`);
  w.ledger.recordLocalRemoval(A, Q);
}

function saveAtQ(w: World) {
  return w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A's restart reads Q and durably queues the bytes as an edit of G, then sends it. */
function readsAndSendsEdit(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: Q,
    base: rev("RG"),
    contentHash: C2,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const isG = (w: World, logical: Parameters<World["ledger"]["identity"]["canonical"]>[0]) =>
  w.ledger.identity.canonical(logical) === w.ledger.identity.linkOf(G);

describe("decision AU after a machine's file covered a path the user's own file had left", () => {
  test("seed 1802: the bytes found at the bound path continue the removed file, and the edit traces", () => {
    const w = new World();
    userFileLeftQ(w);
    machinePutsAndTakes(w, G, C4, "G");
    crash(w);
    const saved = saveAtQ(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(isG(w, saved.logical), true, "the new file is the removed file returning");
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: still a new file, and the edit of the removed file is a conflicting link", () => {
  test("decisions Z, AA and AI: the same save made while the device runs", () => {
    const w = new World();
    userFileLeftQ(w);
    machinePutsAndTakes(w, G, C4, "G");
    const saved = saveAtQ(w);
    crash(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(isG(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the machine put and took another file at the path after the removed one", () => {
    const w = new World();
    userFileLeftQ(w);
    machinePutsAndTakes(w, G, C4, "G");
    machinePutsAndTakes(w, H, C5, "H");
    crash(w);
    const saved = saveAtQ(w);
    restart(w);
    readsAndSendsEdit(w);
    assert.equal(isG(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });
});
