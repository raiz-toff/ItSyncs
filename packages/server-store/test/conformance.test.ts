import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHarness, failedKitCases, type KitReport } from "@obsidockd/protocol/testing";
import { runServerStoreConformance, type ServerStoreSubject } from "@obsidockd/server-core/testing";
import { NodeStoreIo } from "#src/storage.js";
import { KitStoreIo } from "./support/kit-io.js";
import { openSubject, type Subject, Workspace } from "./support/kit-subject.js";

const workspace = new Workspace();
after(() => workspace.end());

function assertWhole(report: KitReport): void {
  assert.equal(report.cases.length, 97);
  for (let rule = 1; rule <= 23; rule++) {
    assert.ok(
      report.cases.some((name) => name.startsWith(`rule ${rule}:`)),
      `rule ${rule} has a case`,
    );
  }
}

/** The kit's harness over stores made by `make`, each reporting its real SQLite connections. */
function run(make: (context: Parameters<Hooks["make"]>[0]) => Subject): Promise<KitReport> {
  let newest: Subject | null = null;
  return runServerStoreConformance(
    createHarness<ServerStoreSubject>({
      make: (context) => {
        newest = make(context);
        return newest;
      },
      reopen: (subject) => {
        newest = (subject as Subject).reopen();
        return newest;
      },
      durabilityReport: () => {
        assert.ok(newest, "a store is open");
        return { engine: "sqlite", connections: newest.store.connectionSettings() };
      },
    }),
  );
}

type Hooks = Parameters<typeof createHarness<ServerStoreSubject>>[0];

test("SqliteServerStore passes the kit on its fault-injecting storage", async () => {
  assertWhole(
    await run(({ storageIo, instance }) =>
      openSubject(workspace, workspace.directory(), new KitStoreIo(storageIo, `store-${instance}`)),
    ),
  );
});

test("SqliteServerStore passes the kit on the real disk", async () => {
  assertWhole(
    await run(() => {
      const directory = workspace.directory();
      return openSubject(workspace, directory, new NodeStoreIo(directory));
    }),
  );
});

/** The kit is the judge only while it can see a fault, so it must see these on this storage too. */
const faults: readonly (readonly [string, (io: KitStoreIo) => void, readonly string[]])[] = [
  [
    "directories",
    (io) => {
      io.flushDirectory = () => {};
    },
    ["rule 2: stored content survives a crash", "rule 6: an applied step is flushed"],
  ],
  [
    "files",
    (io) => {
      io.flushFile = () => {};
    },
    ["rule 2: stored content survives a crash", "rule 6: an applied step is flushed"],
  ],
];
for (const [what, breakIt, caught] of faults) {
  test(`the kit catches a store that never flushes ${what}`, async () => {
    const failed = await failedKitCases(() =>
      run(({ storageIo, instance }) => {
        const io = new KitStoreIo(storageIo, `store-${instance}`);
        breakIt(io);
        return openSubject(workspace, workspace.directory(), io);
      }),
    );
    for (const name of caught) assert.ok(failed.includes(name), `${name} failed`);
  });
}
