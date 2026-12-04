/** Applying a pull entry, rules 5 to 8 with 6a and 6b (T103: FR-049, FR-050, FR-052, FR-053, FR-136). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Response, TransferRequest } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  C9,
  E1,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  type RigOptions,
  rev,
  serveContents,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;
const G1 = fileId("G1");

function pulling(options: RigOptions = {}, serve = serveContents(new Map([["R101", C2]]))): Rig {
  const rig = Rig.synced(options);
  rig.respondTransfer = serve;
  rig.boot();
  return rig;
}

test("rule 5, SP-052: a path the device cannot represent is quarantined; the cursor passes, no delete", () => {
  const rig = pulling({ capabilities: { unrepresentable: [path("bad|name.md")] } });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, path: path("bad|name.md"), content: C2, kind: "create" }),
    ]),
  });
  assert.deepEqual(rig.snapshot().exclusions, [
    {
      fileId: G1,
      path: "bad|name.md",
      kind: "quarantine",
      pulled: { base: rev("R101"), baseHash: hashOf(C2) },
    },
  ]);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  assert.deepEqual(rig.queue(), []);
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
});

test("rule 5: an excluded folder and a file too large for the device are recorded, not written", () => {
  {
    const rig = pulling({ capabilities: { rules: { excludedFolders: [path("private")] } } });
    rig.input({
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: G1, path: path("private/x.md"), content: C2, kind: "create" }),
      ]),
    });
    assert.equal(rig.snapshot().exclusions[0]?.kind, "excluded");
    assert.equal(rig.read(path("private/x.md")), null);
  }
  {
    const rig = pulling({ capabilities: { maxFileSize: 3 } });
    rig.input({
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: G1, path: path("big.bin"), content: C2, kind: "create" }),
      ]),
    });
    assert.equal(rig.snapshot().exclusions[0]?.kind, "placeholder");
    assert.equal(rig.read(path("big.bin")), null);
  }
});

test("rule 6, FR-049: a local file at an ancestor path blocks the write: kept, blocked item, cursor passes", () => {
  const rig = Rig.synced();
  rig.vault.seedFile(path("notes/x"), text("a file where a folder is needed"));
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "app-state", state: "network-regained" });
  // The startup scan recorded notes/x as a new file; its create is outstanding. Answer it.
  if (rig.state.awaiting?.kind === "push") {
    rig.input({
      kind: "response",
      response: {
        kind: "push-result",
        version: 1,
        epoch: E1,
        signedEpoch: null,
        requestCounter: rig.counter(),
        results: rig.lastOps().map((op) => ({
          operationId: op.operationId,
          outcome: "retry-later" as const,
          reason: "x",
        })),
        seen: { seq: 100n as never, check: "c100" as never, epoch: E1, tag: "tag" as never },
      },
    });
  }
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, path: path("notes/x/y.md"), content: C2, kind: "create" }),
    ]),
  });
  assert.equal(rig.read(path("notes/x")), "a file where a folder is needed");
  const blocked = rig.snapshot().blocked.find((b) => b.fileId === G1);
  assert.equal(blocked?.reason, "local-obstacle");
  assert.equal(rig.bindingOf(G1)?.needsCurrent, true);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  assert.ok(rig.notices.includes("blocked-item"));
});

test("rule 6a: a delete entry is a remove intent checking the base content, then a tombstone", () => {
  const rig = pulling();
  rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })]) },
    isKind("vault-apply"),
  );
  const apply = rig.open;
  assert.ok(apply?.kind === "vault-apply");
  assert.equal(apply.intent.action, "remove");
  assert.equal(apply.intent.expectedSource, hashOf(C1));
  assert.equal(apply.intent.expectedTarget, "absent");
  rig.run();
  assert.equal(rig.read(A_MD), null);
  assert.equal(
    rig.bindingOf(F1),
    undefined,
    "the tombstone ends once the cursor passes the delete",
  );
});

test("rule 6b: a move with no content change downloads nothing and moves the file", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C1, path: B_MD, changes: ["path"] }),
    ]),
  });
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
  assert.equal(rig.read(B_MD), C1);
  assert.equal(rig.read(A_MD), null);
  const b = rig.bindingOf(F1);
  assert.equal(b?.path, B_MD);
  assert.deepEqual(b?.base, rev("R101"));
  assert.equal(b?.appliedSeq, 101n);
  const move = rig.emitted.find(isKind("vault-apply"));
  assert.ok(move?.kind === "vault-apply");
  assert.equal(move.intent.action, "move");
  assert.equal(move.intent.expectedSource, hashOf(C1));
  assert.equal(move.intent.expectedTarget, "absent");
});

test("rule 7, FR-053: content is verified with hash-content before the staging commit", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  const kinds = rig.emitted.map((e) => e.kind);
  const hash = kinds.lastIndexOf("hash-content");
  const stage = kinds.lastIndexOf("stage-content");
  assert.ok(kinds.lastIndexOf("transfer") < hash && hash < stage);
  assert.equal(rig.read(A_MD), C2);
});

/** Serves bytes that never match their hash, and optionally a good current revision. */
function corrupt(current: boolean) {
  const served: string[] = [];
  const respond = (request: TransferRequest): Response | null => {
    if (request.kind !== "download") return null;
    const isCurrent = "current" in request.source;
    served.push(isCurrent ? "current" : "revision");
    const good = isCurrent && current;
    const bytes = text(good ? C3 : "tampered");
    return {
      kind: "download",
      version: 1,
      epoch: E1,
      signedEpoch: null,
      requestCounter: null,
      hash: good ? hashOf(C3) : hashOf(C2),
      offset: 0,
      totalSize: bytes.length,
      bytes: Buffer.from(bytes).toString("base64"),
      ...(isCurrent
        ? { current: { revision: rev("R105"), path: A_MD, state: "live" as const } }
        : {}),
    };
  };
  return { served, respond };
}

test("SP-047, FR-049: 3 failed attempts, then the current revision, then a blocked item and the cursor passes", () => {
  const server = corrupt(false);
  const rig = pulling({}, server.respond);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  assert.deepEqual(server.served, ["revision", "revision", "revision", "current"]);
  assert.equal(rig.read(A_MD), C1, "nothing unverified is written");
  assert.equal(rig.store.readStaged(hashOf("tampered")), null, "a mismatch stages nothing");
  const blocked = rig.snapshot().blocked[0];
  assert.equal(blocked?.reason, "verification-failed");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  assert.equal(rig.state.lastError, "verification-failed");
});

test("FR-049: when the named content fails, the verified current revision is written instead", () => {
  const server = corrupt(true);
  const rig = pulling({}, server.respond);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  assert.deepEqual(server.served, ["revision", "revision", "revision", "current"]);
  assert.equal(rig.read(A_MD), C3);
  const b = rig.bindingOf(F1);
  assert.deepEqual(b?.base, rev("R105"));
  assert.equal(b?.baseHash, hashOf(C3));
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("rule 8: a change of path and content is one write intent with the new path", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, content: C2, path: B_MD, changes: ["content", "path"] }),
    ]),
  });
  const writes = rig.emitted.filter((e) => e.kind === "vault-apply");
  assert.equal(writes.length, 1);
  assert.ok(writes[0]?.kind === "vault-apply");
  assert.equal(writes[0].intent.action, "write");
  assert.equal(writes[0].intent.path, A_MD);
  assert.equal(writes[0].intent.toPath, B_MD);
  assert.equal(writes[0].intent.contentHash, hashOf(C2));
  assert.equal(rig.read(B_MD), C2);
});

test("rule 8: a new file is written through an intent that expects its path empty", () => {
  const rig = pulling();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, path: path("notes/g.md"), content: C2, kind: "create" }),
    ]),
  });
  assert.equal(rig.read(path("notes/g.md")), C2);
  const b = rig.bindingOf(G1);
  assert.equal(b?.baseHash, hashOf(C2));
  assert.equal(b?.appliedSeq, 101n);
  assert.equal(b?.heldContentSeq, 101n);
});

test("rule 8, FR-050: a save while the content downloads makes the write fail its expectation and is kept", () => {
  const rig = pulling();
  rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, content: C2 })]) },
    isKind("vault-apply"),
  );
  rig.vault.userSave(A_MD, text(C9));
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(A_MD), C9);
  assert.equal(rig.queue()[0]?.contentHash, hashOf(C9));
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R1"));
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

test("rule 2a: an unrecorded local file at a new file's path is recorded, and the server's file waits", () => {
  const rig = pulling();
  rig.vault.seedFile(path("notes/g.md"), text(C9));
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, path: path("notes/g.md"), content: C2, kind: "create" }),
    ]),
  });
  assert.equal(rig.read(path("notes/g.md")), C9);
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C9));
  const waiting = rig.bindingOf(G1);
  assert.equal(waiting?.needsCurrent, true);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

/** Above the 20-byte limit used by the placeholder tests. */
const BIG = "x".repeat(40);

/** A synced device holding F1 as C1 with a 20-byte limit; R102 serves C2. */
function limited(): Rig {
  return pulling({ capabilities: { maxFileSize: 20 } }, serveContents(new Map([["R102", C2]])));
}

/** F1 grows past the limit at 101 and fits again at 102, in one page. */
function tooLargeThenFits(rig: Rig, fits: Parameters<typeof entry>[0]): Response {
  return page(rig.counter(), [entry({ seq: 101, content: BIG }), entry(fits)]);
}

test("R4-M1, FR-046, FR-049: a fitting revision written over a placeholder ends it once the write lands", () => {
  const rig = limited();
  rig.input(
    { kind: "response", response: tooLargeThenFits(rig, { seq: 102, content: C2 }) },
    isKind("vault-apply"),
  );
  // The placeholder stands until the fitting content is durably in place, never earlier.
  assert.deepEqual(rig.snapshot().exclusions, [{ fileId: F1, path: A_MD, kind: "placeholder" }]);
  const write = rig.open;
  assert.ok(write?.kind === "vault-apply");
  assert.equal(write.intent.action, "write");
  rig.run();
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.snapshot().exclusions, []);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
  // The user's later edit of the file is recorded, so it can reach the server.
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  assert.ok(rig.queue().some((q) => q.contentHash === hashOf(C9)));
});

test("R4-M1: after a crash with the write intent committed, the placeholder ends when the resumed write lands", () => {
  const rig = limited();
  rig.input(
    { kind: "response", response: tooLargeThenFits(rig, { seq: 102, content: C2 }) },
    isKind("vault-apply"),
  );
  rig.crash();
  assert.equal(rig.snapshot().exclusions.length, 1);
  rig.boot();
  assert.equal(rig.read(A_MD), C2);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("R4-M1, rule 6b: a fitting revision whose content is already held ends the placeholder, also on a move", () => {
  {
    const rig = limited();
    rig.input({ kind: "response", response: tooLargeThenFits(rig, { seq: 102, content: C1 }) });
    assert.deepEqual(rig.snapshot().exclusions, []);
    assert.ok(!rig.transfers.some((t) => t.kind === "download"));
  }
  {
    const rig = limited();
    const moved = tooLargeThenFits(rig, {
      seq: 102,
      content: C1,
      path: B_MD,
      changes: ["content", "path"],
    });
    rig.input({ kind: "response", response: moved });
    assert.equal(rig.read(B_MD), C1);
    assert.deepEqual(rig.snapshot().exclusions, []);
    rig.vault.userSave(B_MD, text(C9));
    rig.deliverEvents();
    assert.ok(rig.queue().some((q) => q.contentHash === hashOf(C9)));
  }
});

test("FR-046: while the placeholder stands, a local change at its path is not recorded", () => {
  const rig = limited();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: BIG })]),
  });
  assert.equal(rig.snapshot().exclusions[0]?.kind, "placeholder");
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), []);
});
