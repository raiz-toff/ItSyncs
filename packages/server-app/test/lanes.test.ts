/** The lanes of the machine under real parallel requests, and stops and crashes in the middle. */
import assert from "node:assert/strict";
import http from "node:http";
import { type TestContext, test } from "node:test";
import type { ServerStore } from "@obsidockd/server-core";
import type { Storage } from "#src/storage.js";
import { type RunningApp, startApp, until } from "./support/app.js";
import { openMemoryStorage } from "./support/memory-storage.js";
import { createOperation, RawDevice } from "./support/raw-device.js";

interface Span {
  readonly call: string;
  readonly begin: number;
  end: number;
}

type StoreCall = keyof ServerStore;

const WRITE_LANE: readonly StoreCall[] = [
  "commit",
  "storeContent",
  "applyPlainFile",
  "readOpFacts",
];

/** The store with every call made asynchronous, recorded, and delayed by `delayMs`. */
function slowStorage(
  delayMs: (call: string) => number,
  storage: Storage = openMemoryStorage(),
): { storage: Storage; spans: Span[]; gate: { hold: StoreCall | null; held: (() => void)[] } } {
  const spans: Span[] = [];
  const gate: { hold: StoreCall | null; held: (() => void)[] } = { hold: null, held: [] };
  let clock = 0;
  const store = new Proxy(storage.store, {
    get(target, name: string) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const span: Span = { call: name, begin: clock++, end: Number.POSITIVE_INFINITY };
        spans.push(span);
        if (gate.hold === name) await new Promise<void>((resolve) => gate.held.push(resolve));
        await new Promise((resolve) => setTimeout(resolve, delayMs(name)));
        const result: unknown = value.apply(target, args);
        span.end = clock++;
        return result;
      };
    },
  });
  return { storage: { ...storage, store }, spans, gate };
}

function release(gate: { hold: StoreCall | null; held: (() => void)[] }): void {
  gate.hold = null;
  for (const go of gate.held.splice(0)) go();
}

const entryCount = async (storage: Storage): Promise<number> => {
  const boot = await storage.store.loadBoot();
  return boot.vaults.find((vault) => vault.vaultId === "notes")?.entryCount ?? -1;
};

test("parallel requests never interleave inside the write lane", async (t) => {
  const { storage, spans } = slowStorage(() => Math.random() * 3);
  const app = await startApp(t, { storage });
  const devices = Array.from({ length: 6 }, () => new RawDevice(app.url, app.issue()));
  await Promise.all(devices.map((device) => device.join()));
  const hashes = await Promise.all(
    devices.map((device, i) => device.upload(new TextEncoder().encode(`content ${i}`))),
  );
  spans.length = 0;
  const results = await Promise.all(
    devices.map((device, i) =>
      device.push(
        Array.from({ length: 5 }, (_, n) =>
          createOperation(`d${i}/f${n}.md`, hashes[i] as never, `content ${i}`.length),
        ),
      ),
    ),
  );
  assert.ok(results.every((r) => r.results.every((one) => one.outcome === "committed")));
  // One after another: no write-lane call begins before the last one ended.
  const lane = spans.filter((span) => (WRITE_LANE as string[]).includes(span.call));
  assert.ok(lane.length > 60);
  for (const [i, span] of lane.entries()) {
    const before = lane[i - 1];
    if (before !== undefined) assert.ok(before.end < span.begin, `${before.call}, ${span.call}`);
  }
  // Each push is whole: its five operations have sequences in a row.
  const seqs = results.map((r) => r.results.map((one) => one.position?.seq as bigint));
  for (const list of seqs) {
    const first = list[0] as bigint;
    assert.deepEqual(
      list,
      [0n, 1n, 2n, 3n, 4n].map((n) => first + n),
    );
  }
  assert.equal(new Set(seqs.flat()).size, 30);
  const page = await (devices[0] as RawDevice).pull();
  assert.equal(page.entries.length, 30);
  assert.equal(app.crashes.count, 0);
});

test("a download answers while a commit waits for the disk", async (t) => {
  const { storage, gate } = slowStorage(() => 0);
  const app = await startApp(t, { storage });
  const a = new RawDevice(app.url, app.issue());
  const b = new RawDevice(app.url, app.issue());
  await a.join();
  await b.join();
  const { hash } = await a.create("held.md", "held\n");
  gate.hold = "commit";
  const waiting = a.ask("report", "report-accepted");
  await until(() => gate.held.length === 1, "the commit waits");
  const answer = await b.askTransfer("download", "download", {
    source: { hash },
    offset: 0,
    length: 9,
  });
  assert.equal(Buffer.from(answer.bytes, "base64").toString(), "held\n");
  release(gate);
  await waiting;
});

/** Sends a request whose client can go away. */
function leavable(app: RunningApp, device: RawDevice, body: Record<string, unknown>) {
  const text = JSON.stringify(body);
  const request = http.request(`${app.url}/sync/${body.kind}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
      authorization: `Bearer ${device.paired.token}`,
    },
  });
  request.on("error", () => {});
  request.end(text);
  return request;
}

async function twoDevices(t: TestContext, queueLimit?: number) {
  const { storage, gate } = slowStorage(() => 0);
  const app = await startApp(t, { storage, ...(queueLimit === undefined ? {} : { queueLimit }) });
  const devices = Array.from({ length: 4 }, () => new RawDevice(app.url, app.issue()));
  for (const device of devices) await device.join();
  return { app, gate, devices: devices as [RawDevice, RawDevice, RawDevice, RawDevice] };
}

test("a request whose client left before its turn changes nothing", async (t) => {
  const { app, gate, devices } = await twoDevices(t);
  const [a, b, c] = devices;
  gate.hold = "commit";
  const first = a.ask("report", "report-accepted");
  await until(() => gate.held.length === 1, "the lane is busy");
  // One waits inside the machine, so the next one waits outside it.
  const second = b.ask("report", "report-accepted");
  await until(() => app.app.edge.openExchanges() === 2, "the second waits");
  const body = c.body("report", {});
  const gone = leavable(app, c, body);
  await until(() => app.app.driver.waiting() === 1, "the last request waits");
  gone.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  release(gate);
  await Promise.all([first, second]);
  await until(() => app.app.driver.waiting() === 0, "the queue is empty");
  // The very same request is still fresh.
  assert.equal(c.read(await c.send(body), "report-accepted").kind, "report-accepted");
});

test("a full queue answers 503, and takes requests again later", async (t) => {
  const { app, gate, devices } = await twoDevices(t, 1);
  const [a, b, c, d] = devices;
  gate.hold = "commit";
  const first = a.ask("report", "report-accepted");
  await until(() => gate.held.length === 1, "the lane is busy");
  const rest = [b.ask("report", "report-accepted"), c.ask("report", "report-accepted")];
  await until(() => app.app.driver.waiting() === 1, "the queue is full");
  const body = d.body("report", {});
  const answer = await d.send(body);
  assert.equal(answer.status, 503);
  assert.ok(answer.headers.get("retry-after"));
  release(gate);
  await Promise.all([first, ...rest]);
  assert.equal((await d.send(body)).status, 200);
});

test("a stop during a commit lets it end, starts nothing more, and loses nothing", async (t) => {
  const { storage, gate, spans } = slowStorage(() => 0);
  const app = await startApp(t, { storage, stopGraceMs: 50 });
  const device = new RawDevice(app.url, app.issue());
  await device.join();
  const hash = await device.upload(new TextEncoder().encode("kept\n"));
  const operations = [createOperation("one.md", hash, 5), createOperation("two.md", hash, 5)];
  // The acceptance is the first commit of a push, and the first operation is the second.
  gate.hold = "commit";
  const answer = device.push(operations).then(
    () => "answered",
    () => "no answer",
  );
  await until(() => gate.held.length === 1, "the push began");
  gate.held.shift()?.();
  await until(() => gate.held.length === 1, "an operation's commit waits");
  const stopping = app.stop();
  await new Promise((resolve) => setTimeout(resolve, 150));
  release(gate);
  await stopping;
  assert.equal(await answer, "no answer");
  const ended = spans.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(spans.length, ended, "nothing was performed after the stop");
  assert.equal(await entryCount(storage), 1, "the commit in hand ended");

  // A start on the same storage: the device sends the push again, and each is there once.
  const again = await startApp(t, { storage });
  const back = new RawDevice(again.url, device.paired);
  Object.assign(back, { epoch: device.epoch, lineage: device.lineage, cursor: device.cursor });
  back.counter = device.counter;
  const second = await back.push(operations);
  assert.deepEqual(
    second.results.map((result) => result.outcome),
    ["committed", "committed"],
  );
  assert.equal(await entryCount(storage), 2);
  assert.equal(again.crashes.count, 0);
});

test("a stop lets a short request finish and answers those that wait", async (t) => {
  const { app, gate, devices } = await twoDevices(t);
  const [a, b, c] = devices;
  gate.hold = "commit";
  const first = a.ask("report", "report-accepted");
  await until(() => gate.held.length === 1, "the lane is busy");
  const inside = b.send(b.body("report", {}));
  await until(() => app.app.edge.openExchanges() === 2, "the second waits");
  const outside = c.send(c.body("report", {}));
  await until(() => app.app.driver.waiting() === 1, "the third waits");
  const stopping = app.stop();
  assert.equal((await outside).status, 503);
  release(gate);
  assert.equal((await first).kind, "report-accepted");
  assert.equal((await inside).status, 200);
  await stopping;
  await assert.rejects(fetch(`${app.url}/healthz`), "nothing listens any more");
});

test("a failing store ends the server at once, and it answers nothing more", async (t) => {
  const storage = openMemoryStorage();
  let fail = false;
  const store = new Proxy(storage.store, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        if (fail && name === "commit") throw new Error("disk full: private-path.md");
        return value.apply(target, args);
      };
    },
  });
  const app = await startApp(t, { storage: { ...storage, store }, stopGraceMs: 50 });
  const device = new RawDevice(app.url, app.issue());
  await device.join();
  fail = true;
  const answer = device.send(device.body("report", {})).then(
    (one) => one.status,
    () => 0,
  );
  await until(() => app.crashes.count === 1, "it crashed");
  await app.stop();
  assert.notEqual(await answer, 200);
  const line = app.lines.find((text) => text.includes('"code":"crashed"')) ?? "";
  assert.match(line, /"error":"Error"/);
  assert.match(line, /"effect":"commit"/);
  assert.ok(!app.lines.join("").includes("private-path"));
});

test("a restart on the same storage keeps the epoch and the devices", async (t) => {
  const { storage } = slowStorage(() => 0);
  const first = await startApp(t, { storage });
  const device = new RawDevice(first.url, first.issue());
  await device.join();
  await first.stop();
  const again = await startApp(t, { storage });
  const back = new RawDevice(again.url, device.paired);
  Object.assign(back, { epoch: device.epoch, lineage: device.lineage, cursor: device.cursor });
  back.counter = device.counter;
  assert.equal((await back.ask("report", "report-accepted")).epoch, device.epoch?.epoch);
});
