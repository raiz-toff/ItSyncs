/** The `mixed-version` profile (T234, contract section 3, seeds ending in 9). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  planProfile,
  profileForSeed,
  profileProtocol,
  profileSpec,
  RANDOM_RUN_DEVICES,
} from "#src/profiles.js";
import { runSeedOnce } from "#src/run-seed.js";
import { VERSION_ZERO, VERSION_ZERO_WIRE } from "#src/testing/version-zero.js";
import { generateWorkload } from "#src/workload.js";

test("seeds ending in 9 run mixed-version with one device at the previous version", () => {
  for (const seed of [9, 19, 29, 39, 1239]) {
    assert.equal(profileForSeed(seed), "mixed-version");
    const plan = planProfile(seed);
    assert.equal(plan.profile, "mixed-version");
    assert.deepEqual(plan.devices, RANDOM_RUN_DEVICES);
    assert.equal(plan.previousVersionDevices.length, 1);
    assert.ok(RANDOM_RUN_DEVICES.includes(plan.previousVersionDevices[0] as string));
  }
  assert.equal(
    profileSpec("mixed-version").emphasis,
    "One device at the synthetic previous version",
  );
});

test("each device takes its turn at the previous version, by seed / 10", () => {
  const chosen = [9, 19, 29].map((seed) => planProfile(seed).previousVersionDevices[0]);
  assert.deepEqual(chosen, ["A", "B", "C"]);
  assert.deepEqual(planProfile(39).previousVersionDevices, ["A"]);
});

test("no other profile puts a device at the previous version or registers version 0", () => {
  for (let seed = 0; seed < 9; seed++) {
    const plan = planProfile(seed);
    assert.deepEqual(plan.previousVersionDevices, [], `seed ${seed}`);
    assert.equal(profileProtocol(plan), undefined, `seed ${seed}`);
  }
});

test("mixed-version registers version 0 with the server and on the wire", () => {
  const plan = planProfile(19);
  const protocol = profileProtocol(plan);
  assert.ok(protocol !== undefined);
  assert.deepEqual(protocol.registry.supportedVersions(), [VERSION_ZERO, 1]);
  assert.deepEqual(protocol.wires, [VERSION_ZERO_WIRE]);
  assert.deepEqual(protocol.deviceVersions, { B: [VERSION_ZERO] });
});

test("a mixed-version workload is drawn like any other profile's", () => {
  const workload = generateWorkload(9);
  assert.equal(workload.plan.profile, "mixed-version");
  assert.ok(workload.actions.length > 100);
  assert.ok(workload.actions.some((action) => action.kind === "web-change"));
});

test("a short mixed-version run: the chosen device sends at version 0 and the others at version 1", () => {
  const { run, report } = runSeedOnce({ seed: 9, profile: "mixed-version" }, { maxActions: 12 });
  const versionsOf = (device: string) =>
    new Set(
      run.wire.flatMap((record) =>
        record.event === "request-sent" && record.device === device ? [record.request.version] : [],
      ),
    );
  assert.deepEqual([...versionsOf("A")], [VERSION_ZERO]);
  assert.deepEqual([...versionsOf("B")], [1]);
  assert.deepEqual([...versionsOf("C")], [1]);
  assert.deepEqual(
    report.result.violations.map((v) => `${v.invariant}: ${v.message}`),
    [],
    "the run passes every invariant",
  );
});
