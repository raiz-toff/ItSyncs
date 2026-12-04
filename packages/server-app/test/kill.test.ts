/**
 * A server killed in the middle of two devices' traffic, again and again. Afterwards both devices and
 * the plain files agree, and every text a user saved, and no user replaced or deleted, is in them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { dataDirectory, plainFiles } from "./support/disk.js";
import { HeadlessDevice } from "./support/headless-device.js";
import { freePort, ServerProcess } from "./support/server-process.js";
import { contentsOf, numbers, sorted, Users } from "./support/users.js";

/** Raise it for a longer run, such as `ITSYNCS_KILLS=100`. */
const KILLS = Number(process.env.ITSYNCS_KILLS ?? 8);
const SEED = Number(process.env.ITSYNCS_KILL_SEED ?? 1);
const CHECK_EVERY = 10;
const SETTLE_MS = 240_000;
const MOST_POINTS = 1_200;
const START_POINTS = 12;

test(`${KILLS} kills in the middle of traffic lose nothing`, { timeout: 3_600_000 }, async (t) => {
  const random = numbers(SEED);
  const directory = dataDirectory();
  const server = new ServerProcess(directory, await freePort());
  t.after(() => server.kill());
  server.startDying(-1);
  assert.ok(await server.serving());
  const paired = [await server.pair("a"), await server.pair("b")];
  const devices = paired.map((one) => new HeadlessDevice(server.url, one));
  t.after(() => {
    for (const device of devices) device.end();
  });
  for (const device of devices) {
    device.start();
    device.stayConnected();
  }
  const users = new Users(devices, random);
  const ends = { outside: 0, inside: 0, starting: 0 };
  let checks = 0;

  const disk = (): [string, string][] => sorted(plainFiles(directory));
  const settle = async (): Promise<void> => {
    const until = Date.now() + SETTLE_MS;
    let last: unknown = null;
    for (let round = 0; ; round++) {
      for (const device of devices) {
        if (device.failure !== null) throw device.failure;
        if (round % 8 === 0) device.returnToApp();
      }
      const queues = devices.map((device) => device.queueLength());
      const [a = [], b = []] = devices.map((device) => sorted(contentsOf(device)));
      // Read only once the devices agree, since reading every file takes longer than the sync.
      const onDisk = JSON.stringify([queues, a]) === JSON.stringify([[0, 0], b]) ? disk() : [];
      try {
        assert.deepEqual(queues, [0, 0], "both queues are empty");
        assert.deepEqual(a, b, "both devices agree");
        assert.deepEqual(onDisk, a, "the plain files agree");
        break;
      } catch (cause) {
        last = cause;
      }
      if (Date.now() > until) {
        const names = new Set([...a, ...b].map(([name]) => name));
        const stored = disk();
        for (const name of names) {
          const of = (files: [string, string][]): string =>
            files.find(([one]) => one === name)?.[1].slice(0, 12) ?? "-";
          const [inA, inB, inDisk] = [of(a), of(b), of(stored)];
          if (inA !== inB || inA !== inDisk) {
            t.diagnostic(`${name}: a ${inA}, b ${inB}, disk ${inDisk}`);
          }
        }
        t.diagnostic(
          inspect(
            devices.map((device) => device.waiting()),
            { depth: 8 },
          ),
        );
        t.diagnostic(server.stdout.slice(-4_000));
        throw last;
      }
      await delay(250);
    }
    const held = new Set(plainFiles(directory).values());
    const lost = [...users.alive].filter((text) => !held.has(text)).map((one) => one.slice(0, 40));
    assert.deepEqual(lost, [], "every text is in some file");
    checks++;
  };

  await server.kill();
  for (let kill = 1; kill <= KILLS; kill++) {
    const inside = random(2) === 0;
    // A quarter of them die while the server still puts the last kill right.
    const points = random(4) === 0 ? random(START_POINTS) : random(MOST_POINTS);
    server.startDying(inside ? points : -1);
    if (await server.serving()) {
      const until = Date.now() + (inside ? 5_000 : 20 + random(700));
      while (server.alive && Date.now() < until) {
        users.act();
        await delay(random(25));
      }
      if (server.alive) ends.outside++;
      else ends.inside++;
    } else ends.starting++;
    const ended = await server.kill();
    const died = ended.signal === "SIGKILL" || (process.platform === "win32" && ended.code === 1);
    assert.ok(died, `${JSON.stringify(ended)} ${server.stderr} ${server.stdout.slice(-2000)}`);
    assert.equal(server.stderr, "");
    if (kill % CHECK_EVERY === 0 || kill === KILLS) {
      server.startDying(-1);
      assert.ok(await server.serving());
      await settle();
      if (kill < KILLS) await server.kill();
    }
  }
  const status = (await server.ask("GET", "/status")).body as {
    phase: string;
    contents: { openFindings: number; pendingPlainChanges: number }[];
  };
  assert.equal(status.phase, "serving");
  assert.equal(status.contents[0]?.pendingPlainChanges, 0);
  assert.equal(status.contents[0]?.openFindings, 0, "no file on disk needs the owner");
  const files = devices[0]?.paths().length;
  t.diagnostic(JSON.stringify({ ...ends, checks, ...users.counts, files, status }));
});
