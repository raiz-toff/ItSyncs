/**
 * The first hour with an existing vault, as the engine does it today (specs/008-first-vault, step 1).
 *
 * Each test pairs a device that already has notes, or none, with a server that already has notes,
 * or none, through the real host and the real engine, and writes down what happens: what is sent,
 * what is taken, what becomes a conflict copy, what is deleted (never), and how long it takes on
 * the fake clock. Nothing in the engine is changed or mocked away.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type TestDevice, World } from "#src/index.js";

/** 5,000 in the measured run (`FIRST_VAULT_NOTES=5000`); fewer in the everyday suite, as it is slow. */
const NOTES = Number(process.env.FIRST_VAULT_NOTES ?? 1_000);
/** The longest a case may take on the fake clock. */
const LIMIT = 3_600_000;

type Files = Record<string, string>;

/** A vault of `count` notes in 50 folders. `tag` makes the text of every note different. */
function vault(count: number, tag = ""): Files {
  const out: Files = {};
  for (let i = 0; i < count; i++) {
    out[`folder ${i % 50}/note ${i}.md`] = `# Note ${i}${tag}\n\nSome text of note ${i}.\n`;
  }
  return out;
}

function seed(device: TestDevice, files: Files): void {
  for (const [path, text] of Object.entries(files)) device.io.seed(path, text);
}

interface Run {
  /** Fake time from the start until every device said "synced" with nothing left to do. */
  readonly ms: number;
  /** Requests the server received, by kind. */
  readonly requests: Record<string, number>;
}

function lastState(device: TestDevice): string | undefined {
  return device.status
    .received()
    .flatMap((record) => (record.kind === "status" ? [record.state] : []))
    .at(-1);
}

/** Runs the world until every device says "synced" with an empty queue, or the limit is reached. */
async function settle(world: World, devices: readonly TestDevice[], limitMs: number): Promise<Run> {
  const before = world.server.requests.length;
  const start = world.clock.nowMs();
  const done = (): boolean =>
    devices.every(
      (device) => lastState(device) === "synced" && device.storeDisk.tables.queue.size === 0,
    );
  while (!done()) {
    assert.ok(world.clock.nowMs() - start < limitMs, `not synced within ${limitMs} ms`);
    await world.run(1_000);
  }
  const requests: Record<string, number> = {};
  for (const request of world.server.requests.slice(before)) {
    requests[request.kind] = (requests[request.kind] ?? 0) + 1;
  }
  return { ms: world.clock.nowMs() - start, requests };
}

/** The paths of `actual` that are in none of `known`: the conflict copies. */
function extraPaths(actual: Files, ...known: Files[]): string[] {
  return Object.keys(actual).filter((path) => known.every((files) => !(path in files)));
}

function sent(world: World, kind: string): number {
  return world.server.requests.filter((request) => request.kind === kind).length;
}

function noDeleteOrMove(world: World): void {
  const all = JSON.stringify(world.server.requests.map((request) => request.body));
  assert.ok(!all.includes('"kind":"delete"'), "no delete was sent");
  assert.ok(!all.includes('"kind":"move"'), "no move was sent");
}

/** One line for the notes: what the test saw. */
function note(name: string, run: Run, extra: Record<string, unknown> = {}): void {
  console.log(
    `[first-vault] ${name}: ${JSON.stringify({ seconds: Math.round(run.ms / 1000), ...extra, requests: run.requests })}`,
  );
}

describe("one server, then one device after the other", () => {
  // One world for (a) to (d), in the order a person meets them: the first device, a second one
  // with nearly the same notes, someone else's vault by mistake, and a new empty phone.
  const world = new World();
  const notes = vault(NOTES);
  const onB: Files = { ...notes };
  for (let i = 0; i < 10; i++) delete onB[`folder ${i}/note ${i}.md`];
  for (let i = 0; i < 10; i++)
    onB[`only on b/new ${i}.md`] = `new on B ${i}
`;
  const union = { ...notes, ...onB };
  const devices: TestDevice[] = [];

  test(`(a) a device with ${NOTES} notes pairs with an empty server: all are sent, nothing else`, async () => {
    const a = world.device("A");
    devices.push(a);
    seed(a, notes);
    const wall = Date.now();
    a.start();
    const run = await settle(world, devices, LIMIT);
    assert.deepEqual(world.server.files(), notes);
    assert.deepEqual(a.files(), notes);
    noDeleteOrMove(world);
    note("a", run, { wallMs: Date.now() - wall });
  });

  test("(b) a second device with nearly the same notes: the same are bound, no copy, no conflict", async () => {
    // B never got ten of the notes, and has ten new notes of its own.
    const b = world.device("B");
    devices.push(b);
    seed(b, onB);
    const uploads = sent(world, "upload-chunk");
    const wall = Date.now();
    b.start();
    const run = await settle(world, devices, LIMIT);
    assert.deepEqual(world.server.files(), union);
    for (const device of devices) assert.deepEqual(device.files(), union);
    assert.equal(sent(world, "upload-chunk") - uploads, 10, "only B's ten new notes were sent");
    noDeleteOrMove(world);
    note("b", run, { wallMs: Date.now() - wall });
  });

  test("(c) a device with another vault pairs by mistake: no warning, the vaults are mixed", async () => {
    // C is someone else's vault: 500 notes, 20 of them at the same paths with other text.
    const c = world.device("C");
    devices.push(c);
    const other: Files = {};
    for (let i = 0; i < 480; i++)
      other[`work/${i}.md`] = `work ${i}
`;
    for (let i = 0; i < 20; i++)
      other[`folder ${i + 10}/note ${i + 10}.md`] = `someone else's ${i}
`;
    seed(c, other);
    const wall = Date.now();
    c.start();
    const run = await settle(world, devices, LIMIT);
    const server = world.server.files();
    const copies = extraPaths(server, union, other);
    // Every note of each vault is now on every device. The 20 at the same paths keep the
    // server's text, and C's text becomes a conflict copy next to it.
    assert.equal(Object.keys(server).length, Object.keys(union).length + 480 + 20);
    assert.equal(copies.length, 20);
    for (const [path, text] of Object.entries(union)) assert.equal(server[path], text);
    for (const copy of copies) assert.match(server[copy] ?? "", /^someone else's/);
    for (const device of devices) assert.deepEqual(device.files(), server);
    noDeleteOrMove(world);
    note("c", run, { wallMs: Date.now() - wall, copies: copies.length });
  });

  test("(d) an empty device pairs with a full server: it takes every note, sends nothing", async () => {
    const d = world.device("D");
    devices.push(d);
    const uploads = sent(world, "upload-chunk");
    const wall = Date.now();
    d.start();
    const run = await settle(world, devices, LIMIT);
    assert.deepEqual(d.files(), world.server.files());
    assert.equal(sent(world, "upload-chunk"), uploads);
    noDeleteOrMove(world);
    note("d", run, { wallMs: Date.now() - wall });
  });
});

test("(e) the same notes with other modified times: nothing is sent or changed, no conflict", async () => {
  const world = new World();
  const a = world.device("A");
  const notes = vault(500);
  seed(a, notes);
  a.start();
  await settle(world, [a], LIMIT);

  // A day later, a copy of the same vault is written on another computer: every time differs.
  await world.run(86_400_000);
  const e = world.device("E");
  seed(e, notes);
  const before = world.server.requests.length;
  e.start();
  const run = await settle(world, [a, e], LIMIT);
  assert.deepEqual(world.server.files(), notes);
  assert.deepEqual(e.files(), notes);
  const after = world.server.requests.slice(before).map((request) => request.kind);
  assert.ok(!after.includes("upload") && !after.includes("upload-chunk"), "no content sent");
  assert.ok(!after.includes("download"), "no content taken");
  noDeleteOrMove(world);
  note("e", run);
});

test("(f) the same notes with small differences in 30: 30 conflict copies, no merge", async () => {
  const world = new World();
  const a = world.device("A");
  const notes = vault(500);
  seed(a, notes);
  a.start();
  await settle(world, [a], LIMIT);

  const f = world.device("F");
  const onF: Files = { ...notes };
  for (let i = 0; i < 30; i++) {
    const path = `folder ${i}/note ${i}.md`;
    onF[path] = `${notes[path]}One more line written on F.\n`;
  }
  seed(f, onF);
  f.start();
  const run = await settle(world, [a, f], LIMIT);
  const server = world.server.files();
  const copies = extraPaths(server, notes);
  assert.equal(copies.length, 30, "each different note became a conflict copy");
  for (const [path, text] of Object.entries(notes)) assert.equal(server[path], text, path);
  for (const copy of copies) assert.match(server[copy] ?? "", /One more line written on F/);
  assert.deepEqual(f.files(), server);
  assert.deepEqual(a.files(), server);
  noDeleteOrMove(world);
  note("f", run, { copies: copies.length, example: copies[0] });
});
