/**
 * A server killed while it works on large pushes, again and again: between two commits of one push,
 * with a whole push written and not flushed, with its plain files still to write, and at any write.
 * Afterwards both devices and the plain files agree, and every text a user saved, and no user replaced
 * or deleted, is in them. The devices are the real device machine over HTTP.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { dataDirectory, plainFiles } from "./support/disk.js";
import { HeadlessDevice } from "./support/headless-device.js";
import { freePort, ServerProcess } from "./support/server-process.js";
import { contentsOf, numbers, sorted, Users } from "./support/users.js";

/** Raise it for a longer run, such as `ITSYNCS_GROUP_KILLS=100`. */
const KILLS = Number(process.env.ITSYNCS_GROUP_KILLS ?? 12);
const SEED = Number(process.env.ITSYNCS_KILL_SEED ?? 1);
const CHECK_EVERY = 4;
const SETTLE_MS = 240_000;
const WHERE = ["group", "flush", "plain", "any"] as const;
/** The most moments of each kind that pass before the server dies. */
const MOST = { group: 60, flush: 6, plain: 150, any: 2_500 };

test(`${KILLS} kills inside large pushes lose nothing`, { timeout: 3_600_000 }, async (t) => {
  const random = numbers(SEED);
  const directory = dataDirectory();
  const server = new ServerProcess(directory, await freePort(), { ITSYNCS_LOG_LEVEL: "debug" });
  t.after(() => server.kill());
  server.startDying(-1);
  assert.ok(await server.serving());
  const paired = [await server.pair("a"), await server.pair("b")];
  // The devices send small contents inside their pushes, where the server says it can take them.
  const devices = paired.map((one) => new HeadlessDevice(server.url, one, { batching: true }));
  t.after(() => {
    for (const device of devices) device.end();
  });
  for (const device of devices) {
    device.start();
    device.stayConnected();
  }
  const users = new Users(devices, random);
  const died = { group: 0, flush: 0, plain: 0, any: 0, outside: 0 };
  let groups = 0;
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
    const where = WHERE[(kill - 1) % WHERE.length] as (typeof WHERE)[number];
    server.startDying(random(MOST[where]), where);
    if (await server.serving()) {
      // Large pushes, with a few single changes between them.
      const until = Date.now() + 20_000;
      while (server.alive && Date.now() < until) {
        users.burst(20 + random(60));
        for (let more = random(4); more > 0; more--) users.act();
        await delay(200 + random(600));
      }
    }
    groups += server.stdout.split("commits-grouped").length - 1;
    if (server.alive) died.outside++;
    else died[where]++;
    const ended = await server.kill();
    const dead = ended.signal === "SIGKILL" || (process.platform === "win32" && ended.code === 1);
    assert.ok(dead, `${JSON.stringify(ended)} ${server.stderr} ${server.stdout.slice(-2000)}`);
    assert.equal(server.stderr, "");
    if (kill % CHECK_EVERY === 0 || kill === KILLS) {
      server.startDying(-1);
      assert.ok(await server.serving());
      await settle();
      groups += server.stdout.split("commits-grouped").length - 1;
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
  assert.ok(groups > 0, "commits were made in groups");
  assert.ok(died.group + died.flush + died.plain > 0, "the server died inside a group");
  const files = devices[0]?.paths().length;
  t.diagnostic(JSON.stringify({ died, groups, checks, ...users.counts, files, status }));
});
