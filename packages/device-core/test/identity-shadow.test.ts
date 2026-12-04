/**
 * The seen map and the stamps as the device keeps them (data-model 3.11): kept with no observer, the
 * same with one, and the local IDs of the rows moving as their files do.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, LocalId } from "@obsidockd/protocol";
import { withLocals } from "#src/identity/local-ids.js";
import type { Asked, Decision, IdentityObserver, StampedEvent } from "#src/identity/observer.js";
import { NOTHING_SEEN } from "#src/identity/seen-map.js";
import { EMPTY_SHELF } from "#src/identity/shelf.js";
import { deviceMachine } from "#src/machine.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const TODO = path("todo.md");

class Recorder implements IdentityObserver {
  readonly events: StampedEvent[] = [];
  readonly decisions: Decision[] = [];
  readonly lookups: Asked[] = [];
  stamped(event: StampedEvent): void {
    this.events.push(event);
  }
  resolved(): void {}
  decided(decision: Decision): void {
    this.decisions.push(decision);
  }
  asked(asked: Asked): void {
    this.lookups.push(asked);
  }
  rules(): void {}
  differing(): Decision[] {
    return this.decisions.filter((d) => !d.same);
  }
}

function watched(rig: Rig): Recorder {
  const recorder = new Recorder();
  (rig as { config: Rig["config"] }).config = { ...rig.config, identity: recorder };
  rig.state = deviceMachine.start(rig.config);
  return recorder;
}

/** A save, a rename and a delete, answered by a server that keeps up. */
function story(rig: Rig): void {
  rig.boot();
  rig.answerPulls(pos(100));
  rig.vault.userSave(TODO, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(A_MD, B_MD);
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.vault.userDelete(TODO);
  rig.deliverEvents();
}

test("3.11: a device with no observer keeps the map, the stamps and the rows' local IDs", () => {
  const rig = Rig.synced();
  story(rig);
  const bound = rig.bindingOf(F1)?.local;
  assert.ok(bound !== undefined && bound !== null);
  assert.equal(rig.state.shadow?.seen.at.get(B_MD), bound);
  for (const b of rig.snapshot().bindings) assert.equal("local" in b, true);
  for (const q of rig.queue()) assert.equal("local" in q, q.kind === "create");
});

test("3.11: with an observer the device does exactly the same", () => {
  const plain = Rig.synced();
  story(plain);
  const rig = Rig.synced();
  const recorder = watched(rig);
  story(rig);
  const kinds = (of: Rig): string[] => of.emitted.map((e) => e.kind);
  assert.deepEqual(kinds(rig), kinds(plain));
  assert.deepEqual(rig.queue(), plain.queue());
  assert.deepEqual(recorder.differing(), []);
  assert.ok(recorder.decisions.length >= 4);
});

test("3.11: a bound file's rename and its new file at the old path have their own local IDs", () => {
  const rig = Rig.synced();
  watched(rig);
  story(rig);
  const bound = rig.bindingOf(F1)?.local;
  const created = rig.queue().find((q) => q.kind === "create" && q.contentHash === hashOf(C3));
  assert.ok(bound !== undefined && bound !== null);
  assert.ok(created?.local !== undefined && created.local !== bound);
  assert.equal(rig.state.shadow?.seen.at.get(B_MD), bound);
  assert.equal(rig.state.shadow?.seen.at.get(A_MD), created.local);
});

test("3.11: an acknowledged create's file keeps the create's local ID", () => {
  const rig = Rig.synced();
  watched(rig);
  rig.boot();
  rig.answerPulls(pos(100));
  rig.vault.userSave(TODO, text(C2));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  const [op] = rig.lastOps();
  assert.ok(create?.local !== undefined && op !== undefined);
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: op.operationId,
          outcome: "committed",
          file: F2,
          revision: rev("R2"),
          currentPath: TODO,
          contentHash: hashOf(C2),
          position: pos(101),
        },
      ],
      pos(101),
    ),
  });
  assert.equal(rig.bindingOf(F2)?.local, create.local);
});

test("3.11: a pulled write gives a file never held its local ID, and a restart keeps them all", () => {
  const rig = Rig.synced();
  watched(rig);
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "create", file: F2, path: TODO, content: C2 }),
    ]),
  });
  const before = rig.snapshot().bindings.map((b) => [b.fileId, b.local]);
  assert.equal(new Set(before.map(([, local]) => local)).size, 2);
  rig.crash();
  rig.boot();
  assert.deepEqual(
    rig.snapshot().bindings.map((b) => [b.fileId, b.local]),
    before,
  );
  assert.equal(rig.state.shadow?.seen.at.get(TODO), rig.bindingOf(F2)?.local);
});

test("3.11: in an adopted conflict copy the local file goes from the original to the copy", () => {
  const rig = Rig.synced();
  rig.boot();
  const local = 4 as LocalId;
  const original: Binding = { ...binding({ fileId: F1, path: A_MD }), local };
  const copyItem = {
    operationId: "op-copy" as never,
    position: 0 as never,
    kind: "conflict-copy" as const,
    status: "sent" as const,
    target: { kind: "file" as const, file: F1 },
    base: null,
    contentHash: hashOf(C2),
    deviceVersionHash: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
  const store = { ...rig.snapshot(), bindings: [original], queue: [copyItem] };
  const copy = binding({ fileId: F2, path: A_MD });
  const [tx] = withLocals(
    store,
    {
      putBindings: [copy, { ...original, needsCurrent: true }],
      removeQueue: [copyItem.operationId],
    },
    NOTHING_SEEN,
    EMPTY_SHELF,
    EMPTY_SHELF,
  );
  const ids = new Map(tx.putBindings?.map((b) => [b.fileId, b.local]));
  assert.equal(ids.get(F2), local);
  assert.equal(ids.get(F1), null);
  // Near miss: a copy bound at another path takes nothing from the original.
  const [other] = withLocals(
    store,
    {
      putBindings: [binding({ fileId: F2, path: TODO })],
      removeQueue: [copyItem.operationId],
    },
    { ...NOTHING_SEEN, next: 9 },
    EMPTY_SHELF,
    EMPTY_SHELF,
  );
  assert.notEqual(other.putBindings?.[0]?.local, local);
});

test("3.11: the stamp says whose a delete is when another file was put at its path since", () => {
  const rig = Rig.synced({}, []);
  const recorder = watched(rig);
  rig.boot();
  rig.answerPulls(pos(100));
  const bound = rig.bindingOf(F1)?.local;
  rig.vault.userRename(A_MD, B_MD);
  rig.vault.userSave(A_MD, text(C1));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [deleted] = recorder.events.filter((e) => e.event.kind === "delete");
  assert.ok(deleted?.stamp.kind === "local" && deleted.stamp.local !== bound);
  assert.ok(recorder.decisions.some((d) => d.site === "delete"));
});

test("3.11: in a store that names no local IDs the map names each file by the ID its row gets", () => {
  const others = ["z", "b", "y"].map((n) =>
    binding({ fileId: fileId(`G${n}`), path: path(`${n}.md`) }),
  );
  const rig = Rig.synced({}, others);
  rig.boot();
  const { bindings } = rig.snapshot();
  assert.equal(bindings.length, 4);
  for (const b of bindings) assert.equal(rig.state.shadow?.seen.at.get(b.path), b.local);
});

test("3.11: of two creates of one local file acknowledged together the one that left is not its (seed 3228)", () => {
  const rig = Rig.synced();
  rig.boot();
  const local = 7 as LocalId;
  const item = {
    position: 0 as never,
    kind: "create" as const,
    status: "sent" as const,
    base: null,
    contentHash: hashOf(C2),
    deviceVersionHash: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    local,
  };
  const left = {
    ...item,
    operationId: "left" as never,
    target: { kind: "path" as const, path: TODO },
  };
  const back = {
    ...item,
    operationId: "back" as never,
    target: { kind: "path" as const, path: B_MD },
  };
  const F3 = fileId("F3");
  const gone = binding({ fileId: F2, path: TODO });
  const stands = binding({ fileId: F3, path: B_MD });
  const deleted = {
    ...item,
    operationId: "gone" as never,
    position: 2 as never,
    kind: "delete" as const,
    status: "recorded" as const,
    target: { kind: "file" as const, file: F2 },
    contentHash: null,
    local: undefined,
  };
  const ids = (putQueue: readonly unknown[], putBindings: readonly Binding[]) => {
    const [tx] = withLocals(
      { ...rig.snapshot(), bindings: [], queue: [left, back] as never },
      {
        putBindings,
        putQueue: putQueue as never,
        removeQueue: [left.operationId, back.operationId],
      },
      { ...NOTHING_SEEN, next: 9, at: new Map([[B_MD, local]]) },
      EMPTY_SHELF,
      EMPTY_SHELF,
    );
    return new Map(tx.putBindings?.map((b) => [b.fileId, b.local]));
  };
  for (const puts of [
    [gone, stands],
    [stands, gone],
  ]) {
    const named = ids([deleted], puts);
    assert.equal(named.get(F3), local);
    assert.notEqual(named.get(F2), local);
  }
  // Near miss: with no delete queued the first put keeps the create's own ID, as before.
  assert.equal(ids([], [gone, stands]).get(F2), local);
});
