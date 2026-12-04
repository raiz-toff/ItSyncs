/**
 * Kills of every kind in the middle of two devices' traffic: the server, an app at a random moment, at
 * a step of its database, and in the middle of a write to the vault, with full disks and lost
 * connections in between. Afterwards everything agrees and nothing anybody wrote is lost.
 *
 * `ITSYNCS_KILLS=200` runs the long one, and `ITSYNCS_KILL_SEED` names another order of choices.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { compared, type Device, pair, Server, startFirstSync, World } from "#src/index.js";

const KILLS = Number(process.env.ITSYNCS_KILLS ?? 12);
const SEED = Number(process.env.ITSYNCS_KILL_SEED ?? 1);
/** One kind alone, to find which one a failure needs: 0 server, 3 moment, 5 store, 7 vault, 9 disk or network. */
const ONLY =
  process.env.ITSYNCS_KILL_ONLY === undefined ? null : Number(process.env.ITSYNCS_KILL_ONLY);
const CHECK_EVERY = 10;
/** `ITSYNCS_KILL_SLOW=4` stretches the users' pauses, and `ITSYNCS_KILL_SPEED` sets the app's clock. */
const SLOW = Number(process.env.ITSYNCS_KILL_SLOW ?? 1);
const SPEED = Number(process.env.ITSYNCS_KILL_SPEED ?? 10);
/**
 * `ITSYNCS_KILL_STALL=40` stops everything for a moment after one act in about so many, as a laptop
 * that sleeps or a busy machine does: the app's clock jumps, and it takes that for a suspension.
 */
const STALL = Number(process.env.ITSYNCS_KILL_STALL ?? 0);
/** Longer than the gap the host takes for a suspension, in the app's time. */
const STALL_APP_MS = 12_000;

function numbers(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

test(`${KILLS} kills of every kind lose nothing`, { timeout: 7_200_000 }, async (t) => {
  const random = numbers(SEED);
  // Draws of their own, so a stall changes nothing in the order of acts and kills.
  const stalls = numbers(SEED ^ 0x5bd1e995);
  const stall = (): void => {
    if (STALL === 0 || stalls(STALL) !== 0) return;
    counts.stalls++;
    const until = performance.now() + STALL_APP_MS / SPEED;
    while (performance.now() < until);
  };
  const world = new World(await Server.make({ ITSYNCS_TEST_SERVER: "yes" }));
  t.after(() => world.end());
  const { server, ledger } = world;
  await server.startForStorm();
  const devices = [
    world.device("desk", { speed: SPEED }),
    world.device("phone", { speed: SPEED, phone: true }),
  ] as const;
  for (const device of devices) {
    await device.start();
    await pair(device, server);
    // The button is off while the two sides are compared; the word is asked only after that.
    await compared(device);
    assert.equal(
      device.screen.button("Start first sync").off,
      false,
      "a test server needs no word",
    );
    await startFirstSync(device);
  }
  await world.check();

  const counts = {
    save: 0,
    large: 0,
    rename: 0,
    folder: 0,
    delete: 0,
    both: 0,
    checks: 0,
    answered: 0,
    stalls: 0,
  };
  const kills = { server: 0, moment: 0, store: 0, vault: 0, full: 0, offline: 0 };
  let made = 0;
  let folders = [0, 0];

  const act = (): void => {
    // Every act draws the same numbers whatever the devices hold and however fast the run goes, so
    // a seed names one order of acts and kills: a failure can be run again with the same schedule.
    const [at, pick, choice, where, name, size, large, moved] = [
      random(2),
      random(1 << 30),
      random(40),
      random(4),
      random(40),
      random(30),
      random(200_000),
      random(2),
    ] as [number, number, number, number, number, number, number, number];
    const device = devices[at] as Device;
    if (device.io.dead) return;
    // A name that two users give at once may wait for a person, which is not the subject here. So a
    // user renames only what is in a folder of its own.
    const own = `own ${at}/`;
    const all = [...device.files().keys()].filter((path) => !path.startsWith(`own ${1 - at}/`));
    const some = all[pick % Math.max(1, all.length)];
    const fresh = `${["", "notes/", "notes/deep/", own][where]}f ${name}.md`;
    if (some === undefined || choice < 14) {
      counts.save++;
      ledger.save(device, fresh, size);
    } else if (choice < 24) {
      counts.save++;
      ledger.save(device, some, size);
    } else if (choice < 27 && !some.startsWith(own)) {
      counts.both++;
      for (const each of devices) if (!each.io.dead) ledger.save(each, some);
    } else if (choice < 30) {
      counts.large++;
      const bytes = new Uint8Array(100_000 + large).fill(made++ & 0xff);
      new DataView(bytes.buffer).setUint32(0, made * 2 + at);
      ledger.saveBytes(device, `${own}large ${where}.bin`, bytes);
    } else if (choice < 35) {
      if (!some.startsWith(own)) return;
      counts.rename++;
      device.io.userRename(some, `${own}${["", "moved/"][moved]}r ${at} ${made++}.md`);
    } else if (choice < 36) {
      const from = `${own}folder ${folders[at]}`;
      const inside = [...device.files().keys()].filter((path) => path.startsWith(`${from}/`));
      if (inside.length === 0) {
        for (let i = 0; i < 4; i++) ledger.save(device, `${from}/x ${i}.md`);
      } else {
        counts.folder++;
        folders = folders.with(at, (folders[at] as number) + 1);
        device.io.userRenameFolder(from, `${own}folder ${folders[at]}`);
      }
    } else {
      counts.delete++;
      ledger.delete(device, some);
    }
  };
  /** Acts for about `ms`. The number of acts is the seed's, not the clock's; `until` only skips them. */
  const traffic = async (ms: number, until: () => boolean = () => false): Promise<void> => {
    for (let spent = 0; spent < ms; ) {
      const pause = random(25);
      spent += pause + 1;
      if (until()) {
        // The act's draws, unused, keep the order of what follows.
        for (let draw = 0; draw < 8; draw++) random(1);
        continue;
      }
      act();
      stall();
      await delay(pause * SLOW);
    }
  };
  const again = async (device: Device): Promise<void> => {
    device.kill();
    await device.start();
  };

  for (let kill = 1; kill <= KILLS; kill++) {
    const device = devices[random(2)] as Device;
    const choice = ONLY === null ? random(10) : ONLY;
    ledger.journal.push(
      `${Math.round(performance.now())} kill ${kill} kind ${choice} ${device.name}`,
    );
    if (choice < 3) {
      kills.server++;
      await traffic(20 + random(500));
      await server.kill();
      await traffic(random(200));
      await server.startForStorm();
    } else if (choice < 5) {
      kills.moment++;
      await traffic(20 + random(400));
      await again(device);
    } else if (choice < 7) {
      kills.store++;
      device.killAfterSteps(random(120));
      await traffic(500 + random(300));
      await again(device);
    } else if (choice < 9) {
      kills.vault++;
      device.io.crashAt(random(12), random(2) === 0 ? random(5_000) : null);
      await traffic(600, () => device.io.dead);
      await again(device);
    } else if (random(2) === 0) {
      kills.full++;
      if (random(2) === 0) device.io.free = random(20_000);
      else device.disk.quota = device.disk.usage + random(20_000);
      await traffic(300);
      if (random(2) === 0) await again(device);
      device.io.free = Number.POSITIVE_INFINITY;
      device.disk.quota = Number.POSITIVE_INFINITY;
    } else {
      kills.offline++;
      device.goOffline();
      await traffic(300);
      if (random(2) === 0) await again(device);
      device.goOnline();
    }
    if (kill % CHECK_EVERY === 0 || kill === KILLS) {
      await world
        .check(120_000, () => counts.answered++)
        .catch((cause: unknown) => {
          // `ITSYNCS_KILL_REPORT` names a file for everything the failure said, which is long.
          const report = process.env.ITSYNCS_KILL_REPORT;
          if (report !== undefined) writeFileSync(report, `kill ${kill}\n${String(cause)}`);
          throw new Error(`seed ${SEED}, after kill ${kill}: ${String(cause).slice(0, 400)}`);
        });
      counts.checks++;
      assert.equal(server.errors, "");
    }
  }
  const status = (await server.ask("GET", "/status")) as {
    phase: string;
    contents: { openFindings: number; pendingPlainChanges: number }[];
  };
  assert.equal(status.phase, "serving");
  assert.equal(status.contents[0]?.openFindings, 0);
  assert.equal(status.contents[0]?.pendingPlainChanges, 0);
  for (const device of devices) {
    assert.deepEqual(device.hidden(), [], "nothing is left in the hidden folder");
    const details = await device.details();
    for (const list of ["blocked", "held", "missing"]) assert.equal(details[list], "0", list);
  }
  const { revisions } = server.history();
  t.diagnostic(
    JSON.stringify({
      ...kills,
      ...counts,
      files: devices[0].files().size,
      revisions: revisions.length,
    }),
  );
});
