/** Group commit on its own: what is held back during a large push, and the order at the barrier. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerInput } from "@obsidockd/server-core";
import type { Delivered, DriverPorts } from "#src/driver.js";
import { GROUP_MIN_ITEMS, GroupCommit, itemsOf } from "#src/group-commit.js";

const push = (connection: string, operations: number): ServerInput =>
  ({
    kind: "request",
    connection,
    token: "t",
    body: { kind: "push", operations: Array.from({ length: operations }, () => ({})) },
  }) as ServerInput;

const answer = (connection: string): Delivered =>
  ({ to: "connection", connection, response: { kind: "push" } }) as unknown as Delivered;
const hint = (connection: string, head: number): Delivered =>
  ({ to: "live-update", connection, hint: { kind: "hint", head } }) as unknown as Delivered;
const served = (head: number) =>
  ({ epoch: "e", vaults: [{ vault: "notes", head, headCheck: `c${head}` }] }) as never;
const step = (seq: number) => ({ vaultId: "notes", seq, ordinal: 0, fileId: `f${seq}` }) as never;

/** A store and ports that write down each thing as it really happens. */
function world() {
  const log: string[] = [];
  let unflushed = false;
  let woken = 0;
  const base = {
    store: {
      commit: (transaction: { n: number }) => {
        log.push(`commit ${transaction.n} flushed`);
        return {};
      },
      applyPlainFile: (one: { seq: number }) => {
        log.push(`plain ${one.seq}`);
        return { kind: "applied" };
      },
      storeContent: () => {
        log.push("store-content");
      },
      scanDisk: () => [],
    },
    evidence: {
      recordServed: (state: { vaults: { head: number }[] }) => {
        log.push(`served ${state.vaults[0]?.head}`);
      },
      acceptJournal: () => {},
      adoptVolume: () => {},
      startupCheck: () => ({ kind: "ok" }),
    },
    retention: { floor: () => 0n, contentHeld: () => true, runMaintenance: () => {} },
    auth: { authenticate: () => ({ kind: "invalid" }), bindLineage: () => {} },
    guard: {
      consult: () => {
        log.push("guard");
        return { kind: "apply" };
      },
      consultDiskChanges: () => ({ kind: "apply" }),
    },
    merge: {},
    alerts: {
      alert: () => {
        log.push("alert");
      },
    },
  } as unknown as DriverPorts;
  const group = new GroupCommit({
    store: {
      commit: (transaction, durability) => {
        log.push(`commit ${(transaction as unknown as { n: number }).n} ${durability}`);
        if (durability === "grouped") unflushed = true;
        return {} as never;
      },
      get unflushed() {
        return unflushed;
      },
      flush: () => {
        log.push("flush");
        unflushed = false;
      },
      applyPlainFile: (one) => {
        log.push(`plain ${(one as unknown as { seq: number }).seq}`);
        return { kind: "applied" };
      },
    },
    evidence: base.evidence,
    deliver: (message) =>
      log.push(
        message.to === "live-update"
          ? `hint ${message.connection} ${(message.hint as unknown as { head: number }).head}`
          : `answer ${message.connection}`,
      ),
    wake: () => {
      woken++;
    },
  });
  return { log, group, ports: group.ports(base), woken: () => woken };
}

const commit = (ports: DriverPorts, n: number) => ports.store.commit({ n } as never);

test("the items of a request are its operations or its offers", () => {
  assert.equal(itemsOf(push("c", 3)), 3);
  const offers = {
    kind: "request",
    connection: "c",
    token: null,
    body: { kind: "offer", offers: [1, 2] },
  };
  assert.equal(itemsOf(offers as ServerInput), 2);
  assert.equal(
    itemsOf({ kind: "request", connection: "c", token: null, body: "x" } as ServerInput),
    0,
  );
  assert.equal(
    itemsOf({
      kind: "request",
      connection: "c",
      token: null,
      body: { kind: "pull" },
    } as ServerInput),
    0,
  );
  assert.equal(itemsOf({ kind: "timer", purpose: "retention" } as ServerInput), 0);
});

test("a small push is handled as it always was", () => {
  const { log, group, ports } = world();
  group.laneInput(push("c1", GROUP_MIN_ITEMS - 1));
  commit(ports, 1);
  ports.evidence.recordServed(served(1));
  group.send(hint("live-b", 1));
  assert.deepEqual(ports.store.applyPlainFile(step(1)), { kind: "applied" });
  group.send(answer("c1"));
  assert.deepEqual(log, ["commit 1 flushed", "served 1", "hint live-b 1", "plain 1", "answer c1"]);
  assert.equal(group.idleWork(), false);
});

test("a large push: nothing leaves before the one flush, then the plain files while the lane rests", () => {
  const { log, group, ports, woken } = world();
  group.laneInput(push("c1", GROUP_MIN_ITEMS));
  for (const n of [1, 2, 3]) {
    commit(ports, n);
    ports.evidence.recordServed(served(n));
    group.send(hint("live-b", n));
    assert.deepEqual(ports.store.applyPlainFile(step(n)), { kind: "waiting" });
  }
  assert.deepEqual(log, ["commit 1 grouped", "commit 2 grouped", "commit 3 grouped"]);
  group.send(answer("c1"));
  assert.deepEqual(log.slice(3), ["flush", "served 3", "hint live-b 3", "answer c1"]);
  assert.equal(woken(), 1);
  assert.equal(group.plainWaiting, 3);
  assert.equal(group.idleWork(), true);
  assert.equal(group.idleWork(), true);
  assert.equal(group.idleWork(), false);
  assert.deepEqual(log.slice(7), ["plain 1", "plain 2", "plain 3"]);
  // The next small push is flushed commit by commit again.
  group.laneInput(push("c1", 1));
  commit(ports, 4);
  assert.equal(log.at(-1), "commit 4 flushed");
});

test("an answer of another lane, an alert or the guard passes the barrier first", () => {
  const { log, group, ports } = world();
  group.laneInput(push("c1", 50));
  commit(ports, 1);
  ports.evidence.recordServed(served(1));
  group.send(hint("live-b", 1));
  // A download of another device is answered while the push is under way.
  group.send(answer("c2"));
  assert.deepEqual(log, ["commit 1 grouped", "flush", "served 1", "hint live-b 1", "answer c2"]);
  // The group goes on: the other answer did not end it.
  commit(ports, 2);
  ports.alerts.alert({} as never);
  assert.deepEqual(log.slice(5), ["commit 2 grouped", "flush", "alert"]);
  commit(ports, 3);
  ports.guard.consult({} as never);
  assert.deepEqual(log.slice(8), ["commit 3 grouped", "flush", "guard"]);
  commit(ports, 4);
  ports.evidence.recordServed(served(4));
  group.send(answer("c1"));
  assert.deepEqual(log.slice(11), ["commit 4 grouped", "flush", "served 4", "answer c1"]);
});

test("a request that got no answer ends its group when the next one is taken", () => {
  const { log, group, ports } = world();
  group.laneInput(push("c1", 50));
  commit(ports, 1);
  group.send(hint("live-b", 1));
  group.laneInput({ kind: "timer", purpose: "retention" } as ServerInput);
  assert.deepEqual(log, ["commit 1 grouped", "flush", "hint live-b 1"]);
  commit(ports, 2);
  assert.equal(log.at(-1), "commit 2 flushed");
});

test("no plain file is written while a later group is under way", () => {
  const { log, group, ports } = world();
  group.laneInput(push("c1", 50));
  commit(ports, 1);
  ports.store.applyPlainFile(step(1));
  group.send(answer("c1"));
  group.laneInput(push("c1", 50));
  commit(ports, 2);
  assert.equal(group.idleWork(), false);
  assert.ok(!log.includes("plain 1"));
  group.send(answer("c1"));
  assert.equal(group.idleWork(), false);
  assert.equal(log.at(-1), "plain 1");
});

test("the machine's retry leaves a kept change to the idle work, and takes it back once that has tried", () => {
  const { log, group, ports } = world();
  group.laneInput(push("c1", 50));
  commit(ports, 1);
  ports.store.applyPlainFile(step(1));
  ports.store.applyPlainFile(step(2));
  group.send(answer("c1"));
  // The retry timer's job, in the write lane, while both still wait for the idle work.
  group.laneInput({ kind: "timer", purpose: "plain-file-retry" } as ServerInput);
  assert.deepEqual(ports.store.applyPlainFile(step(1)), { kind: "waiting" });
  assert.deepEqual(ports.store.applyPlainFile(step(2)), { kind: "waiting" });
  assert.ok(!log.some((line) => line.startsWith("plain")));
  assert.equal(group.plainWaiting, 2, "they are not kept twice");
  assert.equal(group.idleWork(), true);
  assert.equal(log.at(-1), "plain 1");
  // The idle work has tried the first: asked again, the store answers for itself.
  assert.deepEqual(ports.store.applyPlainFile(step(1)), { kind: "applied" });
  assert.deepEqual(ports.store.applyPlainFile(step(2)), { kind: "waiting" });
});
