import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createHarness,
  type DeviceStoreSubject,
  failedKitCases,
  runDeviceStoreConformance,
} from "@obsidockd/protocol/testing";
import type { StoreEnvironment } from "#src/environment.js";
import type { OpenOptions, PluginStore } from "#src/index.js";
import { LOGICAL_STORES } from "#src/tables.js";
import { Device } from "./support.js";

interface Subject extends DeviceStoreSubject {
  readonly device: Device;
  readonly store: PluginStore;
}

type Setup = (device: Device) => Partial<StoreEnvironment>;

/** The tables of each logical store, to lose or change behind the store's back. */
const TABLES: Readonly<Record<string, readonly string[]>> = {
  "sync-state": ["state", "decided"],
  bindings: ["bindings"],
  queue: ["queue"],
  staged: ["staged", "pieces"],
  items: ["blocked", "held", "missing", "exclusions"],
  intents: ["intents", "steps"],
};

async function subject(
  device: Device,
  options: Partial<OpenOptions>,
  setup: Setup,
): Promise<Subject> {
  const store = await device.store(options, setup(device));
  const { disk } = device;
  // The generation when the fault is made: an earlier one may have been set aside.
  const database = (): string => device.database(store);
  return {
    device,
    store,
    logicalStores: LOGICAL_STORES,
    loseLogicalStore(name) {
      for (const table of TABLES[name] ?? assert.fail(name)) disk.table(database(), table).clear();
      disk.deleteRow(database(), "meta", `stamp:${name}`);
    },
    disagreeStamp(name) {
      const key = `stamp:${name}`;
      const stamp = new Uint8Array(disk.row(database(), "meta", key).stamp as ArrayBuffer);
      disk.putRow(database(), "meta", key, { key, stamp: stamp.map((byte) => byte ^ 0xff).buffer });
    },
    removeStamp(name) {
      disk.deleteRow(database(), "meta", `stamp:${name}`);
    },
    crashInsideNextWrite(writes) {
      device.browser.killAfterSteps(writes);
    },
  };
}

function run(options: Partial<OpenOptions> = {}, setup: Setup = () => ({})) {
  return runDeviceStoreConformance(
    createHarness<DeviceStoreSubject>({
      make: () => subject(new Device(), options, setup),
      reopen: (before) => {
        const { device } = before as Subject;
        device.restart();
        return subject(device, options, setup);
      },
    }),
  );
}

test("the store passes the port's kit, unchanged", async (t) => {
  const report = await run();
  t.diagnostic(`${report.cases.length} cases, ${report.assertions} assertions`);
  assert.equal(report.cases.length, 20);
});

test("the store passes the kit with content in many pieces", async () => {
  const report = await run({ pieceBytes: 7 });
  assert.equal(report.cases.length, 20);
});

test("the store passes the kit with the heartbeat in place of a Web Lock", async () => {
  const report = await run({}, (device) => {
    device.clock.ms += 60_000;
    return { locks: null };
  });
  assert.equal(report.cases.length, 20);
});

test("the kit fails on a browser that keeps only strict commits and knows no strict ones", async () => {
  // Shows that the kit's durability rule is really tested here, and what such a platform would do.
  const failed = await failedKitCases(() =>
    run({}, (device) => {
      device.browser.knowsDurability = false;
      return {};
    }),
  );
  assert.ok(
    failed.includes("rule 1: a resolved commit returns whole after a crash"),
    failed.join("; "),
  );
});
