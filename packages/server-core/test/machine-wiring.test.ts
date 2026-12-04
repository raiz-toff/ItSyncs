import assert from "node:assert/strict";
import { test } from "node:test";
import { type FileId, isAcknowledging, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import { verifyPosition } from "#src/journal/positions.js";
import { Harness } from "./support/harness.js";
import { createOp, editOp, opId, PORT, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

test("FR-124: a push and a pull that arrive together run one after the other in the write lane", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const hash = h.hold(text("together"));
  const mark = h.effects.length;
  h.step({
    kind: "request",
    connection: "push",
    token: a.token,
    body: a.pushBody([createOp(opId(1), "x.md", hash, 8)]),
  });
  h.step({ kind: "request", connection: "pull", token: b.token, body: b.pullBody() });
  assert.equal(h.state.write.waiting.length, 1, "the pull waits its turn");
  h.pump();
  const lane = h.effects.slice(mark).filter((e) => e.lane === "write");
  const pushAnswer = lane.findIndex(
    (e) => e.kind === "send" && e.message.to === "connection" && e.message.connection === "push",
  );
  const pullStart = lane.findIndex((e, i) => i > 0 && e.kind === "authenticate");
  assert.ok(
    pushAnswer >= 0 && pullStart > pushAnswer,
    "the pull starts after the push's last effect",
  );
  const page = h.sent.find((m) => m.to === "connection" && m.connection === "pull");
  assert.ok(page?.to === "connection" && page.response.kind === "pull-page");
  assert.equal(page.response.entries.length, 1, "so the pull already sees the push's entry");
});

test("FR-124: an edit pushed by A reaches B through the real machine, end to end", () => {
  const h = new Harness().start();
  assert.equal(h.state.phase.kind, "serving");
  const a = h.device("device-a");
  const b = h.device("device-b");

  const first = b.pull();
  assert.deepEqual(first.entries, [], "nothing has been committed yet");
  assert.equal(first.more, false);

  const hash = h.hold(text("hello"));
  const pushed = a.push([createOp(opId(1), "notes/a.md", hash, 5)]);
  const result = pushed.results[0];
  assert.equal(result?.outcome, "committed");
  assert.ok(result !== undefined && isAcknowledging(result.outcome));
  assert.equal(result.contentHash, hash);
  assert.equal(result.currentPath, "notes/a.md");
  assert.equal(result.revision?.epoch, pushed.epoch, "references carry the response's epoch");
  assert.ok(result.position !== undefined);
  assert.ok(verifyPosition(PORT, { vault: VAULT, device: "device-a" }, result.position));
  assert.deepEqual(pushed.seen.seq, result.position.seq, "seen is the head after the commit");

  assert.deepEqual(
    h.store.plainPaths(VAULT),
    ["notes/a.md"],
    "the plain file is written after the commit",
  );
  const hinted = h.hints().map((m) => (m.to === "live-update" ? m.connection : null));
  assert.deepEqual(hinted, ["live:device-b", "live:device-a"], "every accepted device is hinted");

  const page = b.pull();
  assert.equal(page.entries.length, 1);
  const entry = page.entries[0];
  assert.equal(entry?.kind, "create");
  assert.equal(entry?.revisions[0]?.hash, hash);
  assert.equal(entry?.revisions[0]?.file, result.file);
  assert.equal(page.end.seq, result.position.seq);
  assert.equal(page.head.seq, result.position.seq);

  const edited = h.hold(text("hello again"));
  const edit = a.push([
    editOp(opId(2), result.file as FileId, result.revision?.revision as never, edited, 11),
  ]);
  assert.equal(edit.results[0]?.outcome, "committed");
  const next = b.pull();
  assert.deepEqual(
    next.entries.map((e) => e.kind),
    ["edit"],
  );
  assert.equal(next.start.seq, page.end.seq, "the page starts at the cursor");
  assert.deepEqual(h.store.userRead(VAULT, "notes/a.md" as VaultPath), text("hello again"));
  assert.deepEqual(b.pull().entries, [], "B has caught up");
});
