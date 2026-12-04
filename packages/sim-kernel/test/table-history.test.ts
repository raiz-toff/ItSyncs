/** The tables kept for a rollback are exactly the tables as they stood at each head. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { EpochId, Seq } from "@obsidockd/protocol";
import type { ServerStoreDisk } from "@obsidockd/server-core/testing";
import { TableHistory } from "#src/table-history.js";
import { newServerDisk } from "#src/truth.js";

type Tables = ServerStoreDisk["tables"];

/** A whole copy, to compare against: every table copied, nothing shared. */
function copy(tables: Tables): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(tables).map(([name, table]) => [
      name,
      table instanceof Map ? new Map(table) : table instanceof Set ? new Set(table) : table,
    ]),
  );
}

/** Replaces one table, as the store's writes do. */
function write(disk: ServerStoreDisk, change: (tables: Record<string, unknown>) => void): void {
  const next: Record<string, unknown> = { ...disk.tables };
  change(next);
  disk.tables = next as unknown as Tables;
}

describe("the history of the server's tables", () => {
  test("rebuilds every recorded head, whatever changed between them", () => {
    const disk = newServerDisk("e" as EpochId);
    const history = new TableHistory();
    const expected = new Map<bigint, Record<string, unknown>>();
    const record = (head: bigint): void => {
      history.record(head as Seq, disk.tables);
      expected.set(head, copy(disk.tables));
    };

    record(0n);
    write(disk, (t) => {
      t.entries = new Map([["1", { seq: 1n }]]);
      t.positions = new Map([["1", { seq: 1n }]]);
    });
    record(1n);
    write(disk, (t) => {
      t.entries = new Map([...(t.entries as Map<string, unknown>), ["2", { seq: 2n }]]);
      t.diskChanged = new Set(["x"]);
    });
    record(2n);
    write(disk, (t) => {
      const entries = new Map(t.entries as Map<string, unknown>);
      entries.set("1", { seq: 1n, rewritten: true });
      entries.delete("2");
      t.entries = entries;
      t.diskChanged = new Set(["y"]);
      t.meta = { ...(t.meta as object), currentEpoch: "f" };
    });
    record(3n);
    // The same head again, as after a rollback, replaces what was kept for it.
    write(disk, (t) => {
      t.entries = new Map([["9", { seq: 9n }], ...(t.entries as Map<string, unknown>)]);
    });
    record(2n);
    write(disk, (t) => {
      t.blobs = new Map([["b", new Uint8Array([1])]]);
    });
    record(4n);

    for (const [head, tables] of expected) {
      assert.deepEqual(copy(history.at(head as Seq) as Tables), tables, `head ${head}`);
    }
    assert.equal(history.at(7n as Seq), undefined);
  });

  test("rebuilds every table in the exact order its rows were inserted", () => {
    const disk = newServerDisk("e" as EpochId);
    const history = new TableHistory();
    const order = (tables: Tables | undefined, name: "entries" | "diskChanged"): unknown[] => [
      ...((tables as unknown as Record<string, Map<unknown, unknown> | Set<unknown>>)[
        name
      ]?.keys() ?? []),
    ];
    write(disk, (t) => {
      t.entries = new Map([
        ["1", { seq: 1n }],
        ["2", { seq: 2n }],
        ["3", { seq: 3n }],
      ]);
      t.diskChanged = new Set(["x", "y", "z"]);
    });
    history.record(3n as Seq, disk.tables);
    // A middle row deleted, another moved to the end, one changed in place, and a new one added.
    write(disk, (t) => {
      const entries = new Map(t.entries as Map<string, unknown>);
      entries.delete("2");
      entries.delete("1");
      entries.set("1", { seq: 1n, moved: true });
      entries.set("3", { seq: 3n, rewritten: true });
      entries.set("4", { seq: 4n });
      t.entries = entries;
      t.diskChanged = new Set(["z", "x", "w"]);
    });
    history.record(4n as Seq, disk.tables);
    // A pure append keeps the order without a copy of the keys.
    write(disk, (t) => {
      t.entries = new Map([...(t.entries as Map<string, unknown>), ["5", { seq: 5n }]]);
    });
    history.record(5n as Seq, disk.tables);

    const rolledBack = history.at(3n as Seq) as Tables;
    assert.deepEqual(order(rolledBack, "entries"), ["1", "2", "3"]);
    assert.deepEqual(order(rolledBack, "diskChanged"), ["x", "y", "z"]);
    assert.deepEqual(
      [...(rolledBack.entries as Map<string, unknown>).values()],
      [{ seq: 1n }, { seq: 2n }, { seq: 3n }],
    );
    const middle = history.at(4n as Seq);
    assert.deepEqual(order(middle, "entries"), ["3", "1", "4"]);
    assert.deepEqual(order(middle, "diskChanged"), ["z", "x", "w"]);
  });
});
