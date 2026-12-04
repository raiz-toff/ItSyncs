/**
 * Rule 2a, FR-049: a file's own blocked item naming the path it waits for ends when a later pulled
 * entry gives the file another server path while the file stays where it is (seeds 371, 613, 112,
 * 322).
 *
 * The server moves F1 onto the kept file G1's path, so F1 stays at notes/a.md with an item naming
 * notes/b.md. F1's file is then deleted locally and the delete is not acknowledged, so the next
 * entry, which moves F1 elsewhere, is decided by rule 3 and leaves the file where it is. The item
 * must then name F1's new server path, or end when nothing keeps a file there: left naming
 * notes/b.md, it holds F1's fetch back for as long as G1 stays, though F1 no longer wants that path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BlockedItem,
  type OperationId,
  operationIdFromBytes,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const H1 = fileId("H1");
const KEPT = "the user's other file";
const OTHER = "another kept file";
const FREE = path("archive/b.md");
const INBOX = path("inbox.md");

const itemsOf = (rig: Rig): BlockedItem[] => rig.snapshot().blocked.filter((b) => b.fileId === F1);

/** F1 at notes/a.md, G1 kept at notes/b.md, H1 kept at inbox.md; the server moved F1 to b.md. */
function waitingForB(owner: OperationId | null = null): Rig {
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(KEPT));
  rig.vault.seedFile(INBOX, text(OTHER));
  const refused = (file: typeof G1, at: VaultPath): BlockedItem => ({
    path: at,
    reason: "path-collision",
    fileId: file,
    operationId: null,
    contentHash: null,
    targetPath: null,
  });
  rig.store.commit({
    putBindings: [
      binding({ fileId: F1, path: A_MD }),
      binding({ fileId: G1, path: B_MD, baseHash: hashOf(KEPT) }),
      binding({ fileId: H1, path: INBOX, baseHash: hashOf(OTHER) }),
    ],
    putBlocked: [
      refused(G1, B_MD),
      refused(H1, INBOX),
      ...(owner === null
        ? []
        : [
            {
              ...refused(F1, A_MD),
              reason: "local-obstacle" as const,
              operationId: owner,
              targetPath: B_MD,
            },
          ]),
    ],
  });
  rig.boot();
  if (owner === null) {
    const away = entry({ seq: 101, path: B_MD, kind: "move", changes: ["path"] });
    rig.input({ kind: "response", response: page(rig.counter(), [away]) });
  }
  assert.deepEqual(
    itemsOf(rig).map((b) => [b.path, b.targetPath]),
    [[A_MD, B_MD]],
  );
  rig.answerPulls(pos(101));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const removal = rig.queue().find((q) => q.kind === "delete");
  assert.ok(removal !== undefined && removal.status === "sent", "F1's delete is sent, unanswered");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: removal.operationId, outcome: "retry-later", reason: "busy" },
    ]),
  });
  return rig;
}

/** The server's next entry moves F1 to `to`; the pull is answered. */
function movedTo(rig: Rig, to: VaultPath): void {
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  const next = entry({ seq: 102, path: to, kind: "move", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [next], { start: pos(101) }) });
  rig.answerPulls(pos(102));
}

test("rule 2a, FR-049: an entry moving the waiting file to a free path ends its item (seeds 371, 613, 112, 322)", () => {
  const rig = waitingForB();
  movedTo(rig, FREE);
  assert.deepEqual(
    itemsOf(rig),
    [],
    "nothing keeps a file at archive/b.md, so F1 waits for nothing",
  );
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the file stays where it is");
  assert.equal(rig.read(B_MD), KEPT, "G1's file is never overwritten (FR-050)");
  assert.equal(rig.snapshot().blocked.filter((b) => b.fileId === G1).length, 1, "G1's item stays");
});

test("rule 2a, FR-049: an entry moving the waiting file to another taken path aims its item there", () => {
  const rig = waitingForB();
  movedTo(rig, INBOX);
  assert.deepEqual(
    itemsOf(rig).map((b) => [b.path, b.targetPath]),
    [[A_MD, INBOX]],
    "one item, naming the path the server now wants",
  );
  assert.equal(rig.read(INBOX), OTHER, "H1's file is never overwritten (FR-050)");
});

test("rule 2a, FR-049: an entry that names the item's own target leaves the item alone (seed 821 near miss)", () => {
  const rig = waitingForB();
  movedTo(rig, B_MD);
  assert.deepEqual(
    itemsOf(rig).map((b) => [b.path, b.targetPath]),
    [[A_MD, B_MD]],
  );
});

test("rule 2a, decision AG: an item that belongs to a queued operation is left alone", () => {
  const rig = waitingForB(operationIdFromBytes(new Uint8Array(16).fill(7)));
  const owned = itemsOf(rig);
  assert.equal(owned.length, 1, "F1 has the item of a queued operation");
  movedTo(rig, FREE);
  assert.deepEqual(itemsOf(rig), owned);
});
