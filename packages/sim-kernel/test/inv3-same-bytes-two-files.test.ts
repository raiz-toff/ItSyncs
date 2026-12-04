/**
 * INV-3 and two server files with the same bytes at one path, one after the other (seed 2488,
 * high-sequence, device C): F is created at X and moved away, G is created at X with the same bytes,
 * and F is deleted, all pulled together. The device downloads F's revision, writes it at X, then
 * applies F's delete there. The ledger gave the write to G, whose delivery at X is the later one.
 * The download on the wire named F's revision, so the removal is F's, and F's delivered delete
 * explains it.
 *
 * Still reported: no delete of F delivered first, the download named G's revision or only a hash, G's
 * bytes were downloaded too, the download came after the write, F's revision lay at another path,
 * and the user saved at X in between.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId, Seq, VaultPath } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, C2, file, path, rev, World } from "./invariant-fixtures.js";

const F2 = file("F2");
const G = file("G");
const X = path("archive/b.md");
const Y = path("archive/a.md");
const Z = path("archive/z.md");

type Named = "F" | "F moved" | "G" | "hash";

interface Options {
  /** What each download answer before the write named, in order. */
  readonly downloads?: readonly Named[];
  /** The same for an answer that came after the write. */
  readonly after?: readonly Named[];
  readonly deleteDelivered?: boolean;
  readonly userSaved?: boolean;
  readonly createdAt?: VaultPath;
}

const REVISIONS = { F: "RF1", "F moved": "RF2", G: "RG1" } as const;

function world(options: Options = {}): World {
  const { downloads = ["F"], after = [], deleteDelivered = true, createdAt = X } = options;
  const w = new World();
  const deliver = (
    revision: string,
    kind: "create" | "move" | "delete",
    of: FileId,
    at: VaultPath,
  ): void => {
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: w.state.server.currentEpoch,
      seq: w.state.server.journal.at(-1)?.seq as Seq,
      kind,
      file: of,
      revision: rev(revision),
      path: at,
    });
    if (kind !== "delete") {
      w.ledger.recordDelivery({ device: A, file: of, revision: rev(revision), path: at });
    }
  };
  w.commit({ op: "OF", rev: "RF1", kind: "create", hash: C2, file: F2, path: createdAt });
  deliver("RF1", "create", F2, createdAt);
  w.commit({ op: "OM", rev: "RF2", kind: "move", hash: C2, file: F2, path: Y });
  deliver("RF2", "move", F2, Y);
  w.commit({ op: "OG", rev: "RG1", kind: "create", hash: C2, file: G, path: X });
  deliver("RG1", "create", G, X);
  w.commit({ op: "OD", rev: "RF3", kind: "delete", hash: C2, file: F2, path: Y, state: "deleted" });
  if (deleteDelivered) deliver("RF3", "delete", F2, Y);
  const answer = (named: Named): void =>
    w.ledger.recordDownload({
      device: A,
      revision: named === "hash" ? null : rev(REVISIONS[named]),
      contentHash: C2,
    });
  for (const named of downloads) answer(named);
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C2 });
  for (const named of after) answer(named);
  if (options.userSaved === true) {
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
  }
  w.removal(A, X, C2);
  return w;
}

const removals = (w: World) =>
  checkInv3(w.state, w.ledger).filter((finding) => finding.clause === "local-removal").length;

describe("INV-3: a removal of one of two server files with the same bytes at one path", () => {
  test("the setup gives the write to the file delivered there last", () => {
    const w = world();
    assert.equal(w.dev(A).removals[0]?.logical, w.ledger.identity.linkOf(G));
  });

  test("seed 2488 shape: the device downloaded the deleted file's revision", () => {
    assert.equal(removals(world()), 0);
  });

  const nearMisses: [string, Options][] = [
    ["no delete of the file was delivered first", { deleteDelivered: false }],
    ["the device downloaded the other file's revision", { downloads: ["G"] }],
    ["the device downloaded both files' revisions", { downloads: ["F", "G"] }],
    ["the device downloaded the other file's revision after the write", { after: ["G"] }],
    ["the device downloaded the bytes by hash alone", { downloads: ["F", "hash"] }],
    ["the device downloaded nothing", { downloads: [] }],
    ["the download came after the write", { downloads: [], after: ["F"] }],
    ["the downloaded revision lay at another path", { downloads: ["F moved"] }],
    ["the deleted file never lay at the path", { createdAt: Z }],
    ["the user saved the file there in between", { userSaved: true }],
  ];
  for (const [name, options] of nearMisses) {
    test(`still reported: ${name}`, () => {
      assert.equal(removals(world(options)), 1);
    });
  }
});
