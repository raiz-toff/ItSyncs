/** Fetching the current revision of files marked needsCurrent (T104: FR-049, FR-051). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  F1,
  hashOf,
  path,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

/** The marker as decision H fixes it: file, path and kind (decision I adds `pulled`). */
const markerOf = ({
  fileId,
  path: at,
  kind,
}: {
  fileId: unknown;
  path: unknown;
  kind: unknown;
}) => ({
  fileId,
  path: at,
  kind,
});
const CURRENT = { revision: rev("R7"), path: A_MD, content: C3 };

function marked(fields: Partial<Parameters<typeof binding>[0]> = {}): Rig {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true, ...fields })],
  });
  rig.respondTransfer = serveContents(new Map(), CURRENT);
  return rig;
}

test("SP-049, FR-049: once no unacknowledged edit remains, the current revision is read and written", () => {
  const rig = marked().ready();
  const download = rig.transfers.find((t) => t.kind === "download");
  assert.ok(download?.kind === "download");
  assert.deepEqual(download.source, { file: F1, current: true }, "read by file ID (FR-051)");
  assert.equal(rig.read(A_MD), C3);
  const b = rig.bindingOf(F1);
  assert.deepEqual(b?.base, rev("R7"));
  assert.equal(b?.baseHash, hashOf(C3));
  assert.equal(b?.needsCurrent, false);
});

test("FR-049: a queued edit or an unresolved hold keeps the file from being fetched", () => {
  {
    const rig = marked();
    rig.vault.seedFile(A_MD, text(C9));
    rig.ready();
    assert.ok(
      !rig.transfers.some((t) => t.kind === "download"),
      "the local edit is recorded and sent first",
    );
    assert.equal(rig.read(A_MD), C9);
    assert.equal(rig.queue()[0]?.contentHash, hashOf(C9));
  }
  {
    const rig = marked();
    rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: "H1" as never }] });
    rig.ready();
    assert.ok(!rig.transfers.some((t) => t.kind === "download"), "delete-safety owns that choice");
  }
});

test("FR-049: writing the current revision clears the file's blocked item", () => {
  const rig = marked();
  rig.store.commit({
    putBlocked: [
      {
        path: A_MD,
        reason: "verification-failed",
        fileId: F1,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.ready();
  assert.equal(rig.read(A_MD), C3);
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("FR-049: a local obstacle that has gone lets the fetch write the file and clear its blocked item", () => {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [
      binding({
        fileId: "G1" as never,
        path: path("x/y.md"),
        needsCurrent: true,
        heldContentSeq: 0n as never,
        baseHash: hashOf(C3),
        base: rev("R7"),
      }),
    ],
    putBlocked: [
      {
        path: path("x/y.md"),
        reason: "local-obstacle",
        fileId: "G1" as never,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R7"),
    path: path("x/y.md"),
    content: C3,
  });
  rig.ready();
  assert.equal(rig.read(path("x/y.md")), C3);
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.bindingOf("G1" as never)?.needsCurrent, false);
});

test("FR-066, review P7-M2: a local obstacle still in place blocks the fetch once, not again and again", () => {
  const rig = Rig.synced();
  const obstacle = "a file where a folder is needed";
  rig.vault.seedFile(path("x"), text(obstacle));
  rig.store.commit({
    putBindings: [
      // The obstacle is a synced file of its own, as the reconcile's copy of it is.
      binding({ fileId: "X1" as never, path: path("x"), baseHash: hashOf(obstacle) }),
      binding({
        fileId: "G1" as never,
        path: path("x/y.md"),
        needsCurrent: true,
        heldContentSeq: 0n as never,
        baseHash: hashOf(C3),
        base: rev("R7"),
      }),
    ],
    putBlocked: [
      {
        path: path("x/y.md"),
        reason: "local-obstacle",
        fileId: "G1" as never,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.respondTransfer = serveContents(new Map(), {
    revision: rig.bindingOf("G1" as never)?.base ?? rev("R7"),
    path: path("x/y.md"),
    content: C3,
  });
  rig.ready();
  const downloads = rig.transfers.filter((t) => t.kind === "download").length;
  assert.ok(downloads <= 1, `downloaded ${downloads} times while the obstacle stayed`);
  assert.equal(rig.read(path("x")), obstacle, "the obstacle is kept");
  assert.equal(rig.snapshot().blocked[0]?.reason, "local-obstacle");
  assert.equal(rig.bindingOf("G1" as never)?.needsCurrent, true, "fetched after the next sync");
});

test("rule 2a, FR-050: a current revision whose path a kept local file holds is fetched once, not again and again", () => {
  // The server moved F1 to notes/b.md, where this device keeps another file the user moved there
  // and whose own move the server refused (`path-collision`, FR-044).
  const kept = "the user's other file";
  const rig = marked({ needsCurrent: true });
  rig.vault.seedFile(B_MD, text(kept));
  rig.store.commit({
    putBindings: [binding({ fileId: "G1" as never, path: B_MD, baseHash: hashOf(kept) })],
    putBlocked: [
      {
        path: B_MD,
        reason: "path-collision",
        fileId: "G1" as never,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R7"), path: B_MD, content: C3 });
  rig.ready();
  const downloads = rig.transfers.filter((t) => t.kind === "download").length;
  assert.equal(downloads, 1, `downloaded ${downloads} times while the path stayed taken`);
  assert.equal(rig.read(B_MD), kept, "the kept file is never overwritten (FR-050)");
  assert.equal(rig.read(A_MD), C1, "F1 stays at its old path");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "fetched again after the next sync");
});

test("rule 2a, FR-050: a new file whose current path a kept local file holds is fetched once, not again and again", () => {
  const kept = "the user's other file";
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(kept));
  rig.store.commit({
    putBindings: [
      binding({ fileId: "X1" as never, path: B_MD, baseHash: hashOf(kept) }),
      // A file this device has never held, at the path it was told of before the server moved it.
      binding({
        fileId: "G1" as never,
        path: path("notes/c.md"),
        needsCurrent: true,
        heldContentSeq: 0n as never,
        baseHash: hashOf(C3),
        base: rev("R7"),
      }),
    ],
  });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R8"), path: B_MD, content: C3 });
  rig.ready();
  const downloads = rig.transfers.filter((t) => t.kind === "download").length;
  assert.equal(downloads, 1, `downloaded ${downloads} times while the path stayed taken`);
  assert.equal(rig.read(B_MD), kept, "the kept file is never overwritten (FR-050)");
  assert.equal(
    rig.bindingOf("G1" as never)?.needsCurrent,
    true,
    "fetched again after the next sync",
  );
});

test("FR-049: the current revision's path is taken with its content", () => {
  const rig = marked();
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R7"), path: B_MD, content: C3 });
  rig.ready();
  assert.equal(rig.read(B_MD), C3);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
});

test("INV-3: a deleted current revision is a journaled delete, applied through a checked remove", () => {
  const rig = marked();
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R8"),
    path: A_MD,
    content: "",
    state: "deleted",
  });
  rig.ready();
  assert.equal(rig.read(A_MD), null);
  const removal = rig.emitted.find((e) => e.kind === "vault-apply");
  assert.ok(removal?.kind === "vault-apply", "a vault intent removed it");
  assert.equal(removal.intent.action, "remove");
  assert.equal(removal.intent.expectedSource, hashOf(C1), "checked against the content it held");
  assert.deepEqual(rig.queue(), [], "the journaled delete is applied, not sent");
  assert.equal(rig.bindingOf(F1), undefined, "the cursor has passed it (data-model 3.2)");
});

test("FR-049: a fetch that keeps failing records a blocked item and is tried again after the next sync", () => {
  const rig = marked();
  rig.respondTransfer = (request) =>
    request.kind === "download"
      ? {
          kind: "download",
          version: 1,
          epoch: "11111111-1111-4111-8111-111111111111" as never,
          signedEpoch: null,
          requestCounter: null,
          hash: hashOf(C3),
          offset: 0,
          totalSize: 3,
          bytes: Buffer.from("bad").toString("base64"),
          current: { revision: rev("R7"), path: A_MD, state: "live" },
        }
      : null;
  rig.ready();
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.snapshot().blocked[0]?.reason, "verification-failed");
  const attempts = rig.transfers.length;
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: "e" as never, head: 1n as never },
  });
  rig.answerPulls();
  assert.ok(rig.transfers.length > attempts, "the next sync tries again");
});

// Seed 821 at 19 actions (mixed, device B): a file marked needsCurrent whose current revision the
// server has since moved into a folder the device excludes. Rule 5 with owner decision H of
// 2026-11-22 applies to the fetch as to a pulled entry: the device moves its local file into the
// excluded folder and stops syncing it. Nothing downloaded is written there, and the old path is
// free for whatever the server puts there next.
function fetchedIntoArchive(): Rig {
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("archive")] } } });
  rig.store.commit({
    putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true })],
  });
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R7"),
    path: path("archive/a.md"),
    content: C3,
  });
  return rig;
}

test("decision H, FR-049: a fetched current revision inside an excluded folder moves the local file there and ends its syncing", () => {
  const archived = path("archive/a.md");
  const rig = fetchedIntoArchive();
  rig.ready();
  assert.equal(rig.read(archived), C1, "the local bytes moved; nothing downloaded is written");
  assert.equal(rig.read(A_MD), null, "the old path is free");
  assert.deepEqual(
    rig.snapshot().exclusions.filter((e) => e.fileId === F1),
    [
      {
        fileId: F1,
        path: archived,
        kind: "excluded",
        pulled: { base: rev("R1"), baseHash: hashOf(C1) },
      },
    ],
    "the marker names the revision whose bytes moved there (decision I)",
  );
  const b = rig.bindingOf(F1);
  assert.ok(b === undefined || b.tombstone === true, "the binding ended");
  assert.deepEqual(rig.queue(), []);
  const fetches = rig.transfers.length;
  rig.answerPulls();
  assert.equal(rig.transfers.length, fetches, "it is not fetched again on every sync");
});

test("decision H, rule 2a: a fetch into an excluded folder whose target a local file occupies keeps the file with an item naming it", () => {
  const archived = path("archive/a.md");
  const rig = fetchedIntoArchive();
  rig.vault.seedFile(archived, text(C2));
  rig.ready();
  assert.equal(rig.read(archived), C2, "the local file at the target is kept");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  const item = rig.snapshot().blocked.find((b) => b.fileId === F1);
  assert.equal(item?.targetPath, archived);
  assert.deepEqual(rig.queue(), []);
});

test("decision H, FR-119: a fetch into an excluded folder of a missing file keeps it missing, records the exclusion, writes nothing", () => {
  const archived = path("archive/a.md");
  const rig = fetchedIntoArchive();
  rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: null }] });
  rig.vault.evict(A_MD);
  rig.ready();
  assert.equal(rig.read(archived), null);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map(markerOf),
    [{ fileId: F1, path: archived, kind: "excluded" }],
  );
});

// Seed 622 at 15 actions (its run is in sim-kernel's run-seed list): the device's bytes of F left as
// a conflict copy, so it holds nothing of F when it fetches F's current revision inside the excluded
// folder. A file the device was told about and holds no bytes of gives way to the exclusion; no
// missing item is invented.
test("decision H: a fetch into an excluded folder of a file the device holds no bytes of leaves only an exclusion", () => {
  const archived = path("archive/a.md");
  const rig = fetchedIntoArchive();
  rig.store.commit({
    putBindings: [
      binding({ fileId: F1, path: A_MD, needsCurrent: true, heldContentSeq: 0n as never }),
    ],
  });
  rig.vault.evict(A_MD);
  rig.ready();
  assert.equal(rig.read(archived), null);
  assert.equal(rig.bindingOf(F1), undefined);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(
    rig
      .snapshot()
      .exclusions.filter((e) => e.fileId === F1)
      .map(markerOf),
    [{ fileId: F1, path: archived, kind: "excluded" }],
  );
});

test("near miss: a current revision at a path outside the excluded folder is written there", () => {
  const moved = path("daily/a.md");
  const rig = Rig.synced({ capabilities: { rules: { excludedFolders: [path("archive")] } } });
  rig.store.commit({
    putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true })],
  });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R7"), path: moved, content: C3 });
  rig.ready();
  assert.equal(rig.read(moved), C3);
  assert.equal(rig.bindingOf(F1)?.path, moved);
  assert.deepEqual(rig.snapshot().exclusions, []);
});
