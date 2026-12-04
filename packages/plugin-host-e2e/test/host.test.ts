/** The host as a whole: the network, hints, suspension, the run guard and the log. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type TestDevice, type TestDeviceOptions, World } from "#src/index.js";

async function pair(options: TestDeviceOptions = {}): Promise<{
  world: World;
  a: TestDevice;
  b: TestDevice;
}> {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B", options);
  a.io.seed("n.md", "one");
  a.start();
  b.start();
  await world.run(options.live === false ? 290_000 : 5_000);
  assert.deepEqual(b.files(), { "n.md": "one" });
  return { world, a, b };
}

test("a hint brings a change within seconds, and without hints the periodic pull does", async () => {
  const live = await pair();
  live.a.io.userSave("n.md", "two");
  await live.world.run(5_000);
  assert.deepEqual(live.b.files(), { "n.md": "two" });

  const quiet = await pair({ live: false });
  quiet.a.io.userSave("n.md", "two");
  await quiet.world.run(5_000);
  assert.deepEqual(quiet.b.files(), { "n.md": "one" });
  await quiet.world.run(271_000);
  assert.deepEqual(quiet.b.files(), { "n.md": "two" });
});

test("lost requests, lost answers, error statuses and silence only delay", async () => {
  const fates = ["lose-request", "lose-answer", "hang", { status: 500 }, { status: 413 }] as const;
  for (const fate of fates) {
    const { world, a, b } = await pair();
    let faults = 3;
    world.server.fate = (_kind, device) => {
      if (device !== "B" || faults === 0) return "answer";
      faults--;
      return fate;
    };
    b.io.userSave("n.md", "from B");
    b.io.userSave("big.md", "x".repeat(200_000));
    await world.run(1_200_000);
    const label = JSON.stringify(fate);
    assert.equal(faults, 0, label);
    assert.deepEqual(a.files(), b.files(), label);
    assert.equal(a.io.text("n.md"), "from B", label);
    assert.equal(a.io.text("big.md")?.length, 200_000, label);
    assert.deepEqual(b.stopped, [], label);
    const creates = new Set(
      world.server.requests
        .filter((request) => request.kind === "push")
        .flatMap((request) => request.body.operations as { kind: string; operationId: string }[])
        .filter((operation) => operation.kind === "create")
        .map((operation) => operation.operationId),
    );
    assert.equal(creates.size, 1, `${label}: a retry names the same operation`);
  }
});

test("a server that never answers is asked again, and the open requests stay bounded", async () => {
  const { world, b } = await pair();
  let asked = 0;
  let silent = true;
  world.server.fate = (_kind, device) => {
    if (device !== "B" || !silent) return "answer";
    asked++;
    return "hang";
  };
  b.io.userSave("n.md", "never sent");
  await world.run(7_200_000);
  assert.ok(asked >= 8 && asked <= 8 * 9, `${asked} requests in two hours`);
  assert.deepEqual(b.stopped, []);
  const last = b.status.received().findLast((record) => record.kind === "status");
  assert.equal(last?.kind === "status" ? last.state : null, "offline");
  silent = false;
  await world.run(1_200_000);
  assert.equal(world.server.files()["n.md"], "never sent", "it goes on once the server answers");
});

test("a suspension with no events is followed by a scan", async () => {
  const { world, a, b } = await pair();
  // The app is frozen, and the platform drops what happened meanwhile (X7-C).
  b.io.outsideWrite("n.md", "written while suspended");
  (b.io as unknown as { behaviour: unknown }).behaviour = {
    ...b.io.behaviour,
    eventCopies: () => 0,
  };
  b.io.outsideWrite("n.md", "written while suspended, again");
  await world.clock.suspend(600_000);
  await world.run(60_000);
  assert.equal(a.io.text("n.md"), "written while suspended, again");
  assert.ok(b.log.count("suspension-noticed") >= 1);
});

test("a return to the app after a while pulls and scans", async () => {
  const { world, b } = await pair({ live: false });
  b.host?.appState("background");
  (b.io as unknown as { behaviour: unknown }).behaviour = {
    ...b.io.behaviour,
    eventCopies: () => 0,
  };
  b.io.outsideWrite("n.md", "written in the background");
  await world.run(120_000);
  assert.equal(world.server.files()["n.md"], "one");
  b.host?.appState("returned-to-app");
  await world.run(5_000);
  assert.equal(world.server.files()["n.md"], "written in the background");
});

test("on a phone no file changes in the background, on a desktop it does", async () => {
  const desktop = await pair();
  desktop.b.host?.appState("background");
  desktop.a.io.userSave("n.md", "two");
  await desktop.world.run(5_000);
  assert.deepEqual(desktop.b.files(), { "n.md": "two" });

  const { world, a, b } = await pair({ assumptions: { holdChangesInBackground: true } });
  b.host?.appState("background");
  a.io.userSave("n.md", "two");
  await world.run(60_000);
  assert.deepEqual(b.files(), { "n.md": "one" });
  b.host?.appState("returned-to-app");
  await world.run(5_000);
  assert.deepEqual(b.files(), { "n.md": "two" });
});

test("one vault, two copies: the second stays passive and touches nothing", async () => {
  const { world, b } = await pair();
  const first = b.host;
  const requests = world.server.requests.length;
  b.start();
  await world.run(1_000);
  assert.deepEqual(b.stopped, ["another-copy"]);
  assert.equal(world.server.requests.length, requests);
  assert.equal(first?.driver.running, true);
});

test("the log holds codes, counts and flags, and nothing a user wrote", async () => {
  const { world, a, b } = await pair();
  a.io.userSave("secret name.md", "secret content");
  b.io.userRename("n.md", "other secret.md");
  await world.run(10_000);
  b.kill();
  b.start();
  await world.run(10_000);
  for (const device of [a, b]) {
    assert.ok(device.log.lines.length > 5);
    for (const line of device.log.lines) {
      assert.match(line.code, /^[a-z-]+$/);
      for (const value of Object.values(line.fields)) {
        assert.ok(typeof value === "number" || typeof value === "boolean");
      }
    }
  }
});
