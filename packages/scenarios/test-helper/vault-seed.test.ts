/**
 * A large synced vault seeded in one step (`seedSyncedFiles`) must leave a state the checker cannot
 * tell from one built another way.
 *
 * - Placed in one write (`seed-server-creates`) or stored, committed and applied file by file
 *   through the store: the same tables, plain files, ledger log and final state, and the same
 *   findings when the run then breaks an invariant over the seeded files.
 * - Seeded or made by real creates on a device: the same files on the server and on every device,
 *   the same bindings, a ledger that links each seeded file and holds its version on each device,
 *   no finding, and the same invariants broken when a planted device fault then deletes one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256ContentHash, type VaultPath } from "@obsidockd/protocol";
import {
  type DeviceMachine,
  plantedFault,
  type RunResult,
  SCRIPTED_VAULT,
} from "@obsidockd/sim-kernel";
import { type SyncedFilesSpec, seedSyncedFiles } from "#src/vault-seed.js";
import { World } from "#src/world.js";

const COUNT = 40;

const pathOf = (index: number): string => `seeded/${String(index).padStart(3, "0")}.md`;
const contentOf = (index: number): string => `seeded note ${index}`;

/** A device machine that turns each bound file a scan misses into a delete the user never asked for. */
const deletesMissing = () => plantedFault("missing-becomes-delete").device?.() as DeviceMachine;

function seededWorld(
  via: SyncedFilesSpec["via"],
  count = COUNT,
  deviceMachine?: DeviceMachine,
): World {
  const world = new World({
    baseline: true,
    ...(deviceMachine === undefined ? {} : { deviceMachine }),
  });
  world.deviceA.crash();
  world.deviceB.crash();
  seedSyncedFiles(world.run, {
    count,
    path: pathOf,
    content: contentOf,
    devices: ["A", "B"],
    ...(via === undefined ? {} : { via }),
  });
  world.deviceA.restart();
  world.deviceB.restart();
  world.settle();
  return world;
}

/** Every server table, row by row in the store's own order. */
function tableRows(world: World): Record<string, unknown> {
  const tables = world.run.serverTables() as unknown as Record<string, unknown>;
  const rows: Record<string, unknown> = {};
  for (const [name, table] of Object.entries(tables)) {
    rows[name] = table instanceof Map || table instanceof Set ? [...table.entries()] : table;
  }
  return rows;
}

function plainFiles(world: World): [string, string][] {
  const store = world.run.serverStore;
  return store
    .plainPaths(SCRIPTED_VAULT)
    .map((path) => [path, sha256ContentHash(store.userRead(SCRIPTED_VAULT, path) as Uint8Array)]);
}

function findings(result: RunResult): string[] {
  return result.violations.map((violation) => `${violation.invariant} ${violation.message}`).sort();
}

test("seeded creates placed in one write leave the store, ledger and truth as file-by-file seeding", () => {
  const direct = seededWorld("direct");
  const stored = seededWorld("store");

  assert.deepEqual(tableRows(direct), tableRows(stored));
  assert.deepEqual(plainFiles(direct), plainFiles(stored));
  assert.equal(plainFiles(direct).length, COUNT + 1);
  assert.deepEqual(direct.run.ledger.log, stored.run.ledger.log);
  assert.deepEqual(direct.truth(), stored.truth());

  const directResult = direct.finish();
  const storedResult = stored.finish();
  assert.deepEqual(findings(directResult), []);
  assert.deepEqual(findings(storedResult), []);
  assert.equal(directResult.finalStateDigest, storedResult.finalStateDigest);
});

test("an invariant broken over the seeded files is found alike after either way of seeding", () => {
  const results = (["direct", "store"] as const).map((via) => {
    const world = seededWorld(via, 12, deletesMissing());
    deleteWhileDown(world);
    return world.finish();
  });
  const [direct, stored] = results as [RunResult, RunResult];
  assert.ok(findings(direct).length > 0, "the planted delete must break an invariant");
  assert.deepEqual(findings(direct), findings(stored));
  assert.equal(direct.finalStateDigest, stored.finalStateDigest);
});

// Against real creates.

const REAL = 6;

/**
 * The user deletes a seeded file on A while A is down, so A's scan misses it on restart, and a
 * device that turns a missed file into a delete sends one the user never asked for (SP-217).
 */
function deleteWhileDown(world: World): void {
  world.deviceA.crash();
  world.deviceA.remove(pathOf(2));
  world.deviceA.restart();
  world.settle();
}

/** A creates the files and every device pulls them, as real operations build the vault. */
function createdWorld(deviceMachine?: DeviceMachine): World {
  const world = new World({
    baseline: true,
    ...(deviceMachine === undefined ? {} : { deviceMachine }),
  });
  for (let index = 1; index <= REAL; index += 1) {
    world.deviceA.create(pathOf(index), contentOf(index));
  }
  world.settle();
  return world;
}

interface Shape {
  readonly server: readonly string[];
  readonly entries: readonly string[];
  readonly devices: readonly string[];
  readonly queues: readonly number[];
  readonly items: readonly number[];
}

/** What true state says, with every ID left out: paths, contents, kinds and bindings. */
function shapeOf(world: World): Shape {
  const truth = world.truth();
  const latest = new Map<string, (typeof truth.server.revisions)[number]>();
  for (const revision of truth.server.revisions) {
    const known = latest.get(revision.file);
    if (known === undefined || revision.ordinal > known.ordinal)
      latest.set(revision.file, revision);
  }
  return {
    server: [...latest.values()]
      .map((revision) => `${revision.path} ${revision.state} ${revision.contentHash}`)
      .sort(),
    entries: truth.server.journal.map((entry) => entry.kind),
    devices: truth.devices
      .flatMap((device) => [
        ...device.files.map((file) => `${device.device} file ${file.path} ${file.contentHash}`),
        ...device.bindings.map(
          (binding) => `${device.device} bound ${binding.path} ${binding.baseHash}`,
        ),
      ])
      .sort(),
    queues: truth.devices.map((device) => device.queue.length),
    items: truth.devices.map((device) => device.items.length),
  };
}

/** What the ledger judges about each file: linked, live, and held by each device as a version. */
function ledgerJudgements(world: World): string[] {
  const { ledger } = world.run;
  const out: string[] = [];
  for (let index = 1; index <= REAL; index += 1) {
    const path = pathOf(index) as VaultPath;
    const live = ledger.liveRevisionAt(path);
    const logical = live === null ? null : ledger.identity.linkOf(live.file);
    out.push(`${path} live ${live?.contentHash ?? "none"} linked ${logical !== null}`);
    for (const device of world.run.devices) {
      const held = ledger.identity.occupant(device, path);
      const version = held === null ? null : ledger.identity.version(held.version);
      out.push(
        `${path} on ${device}: ${version?.contentHash ?? "none"} same file ${
          version !== null &&
          logical !== null &&
          ledger.identity.canonical(version.logical) === ledger.identity.canonical(logical)
        }`,
      );
    }
  }
  return out;
}

test("a seeded vault has the shape and ledger judgements of one made by real creates", () => {
  const created = createdWorld();
  const seeded = seededWorld("direct", REAL);
  const createdShape = shapeOf(created);
  const seededShape = shapeOf(seeded);
  assert.deepEqual(seededShape, createdShape);
  assert.deepEqual(ledgerJudgements(seeded), ledgerJudgements(created));
  assert.ok(ledgerJudgements(seeded).every((line) => !line.includes("none")));
  assert.ok(ledgerJudgements(seeded).every((line) => !line.endsWith("false")));

  assert.deepEqual(findings(created.finish()), []);
  assert.deepEqual(findings(seeded.finish()), []);
});

/**
 * A delete the user never asked for is found over a seeded file as over a created one. (Seeded
 * files went through no device queue, as the baseline's F did not (G8), so no version of theirs was
 * ever acknowledged, and INV-7, which guards acknowledged and queued versions, owes them nothing.)
 */
test("a planted delete of a seeded file breaks the invariants it breaks for a created file", () => {
  const kinds = [createdWorld(deletesMissing()), seededWorld("direct", REAL, deletesMissing())].map(
    (world) => {
      deleteWhileDown(world);
      return [...new Set(world.finish().violations.map((violation) => violation.invariant))].sort();
    },
  );
  const [created, seeded] = kinds as [string[], string[]];
  assert.ok(created.includes("INV-3"));
  assert.deepEqual(seeded, created);
});
