/** What the user chooses never disturbs what the core is in the middle of. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import type { DeviceMachine } from "@obsidockd/plugin-host";
import { World } from "#src/index.js";

/**
 * The host hands a choice over as it comes, in the middle of any work, and the core keeps it until the
 * work under way has ended (FR-134). One that arrives while a page is applied is carried out, and the
 * entry it arrived at is applied too.
 */
test("a missing file is downloaded again while a page is applied, and no entry is skipped", async () => {
  const real = deviceMachine as DeviceMachine;
  for (let at = 1; at <= 40; at++) {
    const world = new World();
    const a = world.device("A");
    const b = world.device("B");
    for (let i = 0; i < 3; i++) b.io.seed(`old/${i}.md`, `old ${i}`);
    a.start();
    b.start();
    await world.run(5_000);
    a.kill();
    for (let i = 0; i < 3; i++) a.io.outsideDelete(`old/${i}.md`);
    for (let i = 0; i < 6; i++) b.io.userSave(`new/${i}.md`, `new ${i}`);
    b.io.userSave("old/0.md", "edited");
    await world.run(5_000);
    let looks = 0;
    const chosen = new Set<string>();
    const missing = [...a.storeDisk.tables.missing.values()];
    assert.equal(missing.length, 0);
    const machine: DeviceMachine = {
      start: (config) => real.start(config),
      step: (state, input: DeviceInput, env) => {
        const step = real.step(state, input, env);
        for (const effect of step.effects) {
          const { kind } = effect as { kind: string };
          if (!kind.startsWith("vault-") && kind !== "transfer") continue;
          if (++looks !== at) continue;
          queueMicrotask(() => {
            for (const item of a.storeDisk.tables.missing.values()) {
              chosen.add(item.fileId);
              a.host?.userChoice({ item: "missing", file: item.fileId, choice: "download-again" });
            }
          });
        }
        return step;
      },
    };
    a.start(machine);
    await world.run(120_000);
    const left = [...a.storeDisk.tables.missing.values()];
    assert.ok(!left.some((item) => chosen.has(item.fileId)), `a choice at look ${at} is not lost`);
    for (const item of a.storeDisk.tables.missing.values()) {
      a.host?.userChoice({ item: "missing", file: item.fileId, choice: "download-again" });
    }
    await world.run(60_000);
    assert.deepEqual(a.files(), world.server.files(), `the choice at look ${at}`);
    assert.deepEqual(a.files(), b.files());
  }
});
