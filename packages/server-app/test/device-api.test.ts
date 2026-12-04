/**
 * What a paired device reads of its own vault beside the protocol: second copies, a file's versions,
 * one version's text, and its own name. Read-only, one vault, a budget for each device.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256ContentHash } from "@obsidockd/protocol";
import { DEVICE_CONTENTS_PER_MINUTE } from "#src/device-api.js";
import { startAdmin } from "./support/admin.js";
import { deleteOperation, editOperation, newOperationId, RawDevice } from "./support/raw-device.js";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

async function ask(
  url: string,
  route: string,
  token: string | null,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const answer = await fetch(`${url}/device/${route}`, {
    method: init.method ?? "GET",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return {
    status: answer.status,
    body: JSON.parse(await answer.text()) as Record<string, unknown>,
    headers: answer.headers,
  };
}

test("a device reads the second copies, the versions and the text of its own vault alone", async (t) => {
  const app = await startAdmin(t);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  const made = await a.create("a.md", "one\n");
  const file = String(made.result?.file);
  const first = made.result?.revision;
  assert.ok(first !== undefined);
  // An edit, and then a copy of what this device had made from the first version.
  const two = text("two\n");
  const edited = await a.push([
    editOperation(file, first, await a.upload(two), two.length) as never,
  ]);
  assert.equal(edited.results[0]?.outcome, "committed");
  const mine = text("mine\n");
  const copied = await a.push([
    {
      kind: "conflict-copy",
      operationId: newOperationId(),
      envelope: null,
      file,
      base: first,
      content: { hash: await a.upload(mine), size: mine.length },
    } as never,
  ]);
  assert.equal(copied.results[0]?.outcome, "conflict-copy");
  const copy = copied.results[0]?.copy;
  assert.ok(copy !== undefined);

  const listed = await ask(app.url, "conflicts", a.paired.token);
  assert.equal(listed.status, 200);
  const policy = String(listed.headers.get("content-security-policy")).split("; ");
  assert.ok(policy.includes("sandbox") && policy.includes("default-src 'none'"));
  assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.deepEqual(listed.body, {
    conflicts: [
      {
        copy: {
          file: copy.file,
          path: copy.path,
          revision: copy.revision.revision,
          hash: sha256ContentHash(mine),
          size: mine.length,
        },
        original: {
          file,
          path: "a.md",
          revision: edited.results[0]?.revision?.revision,
          hash: sha256ContentHash(two),
          size: two.length,
        },
        madeAtMs: (listed.body.conflicts as { madeAtMs: number }[])[0]?.madeAtMs,
      },
    ],
    next: null,
  });

  const history = await ask(app.url, `history?file=${file}`, a.paired.token);
  assert.equal(history.status, 200);
  const versions = history.body.versions as { revision: string; current: boolean }[];
  assert.deepEqual(
    versions.map((v) => v.current),
    [true, false],
    "newest first, the newest is current",
  );
  const old = await ask(app.url, `version?revision=${versions[1]?.revision}`, a.paired.token);
  assert.deepEqual([old.body.kind, old.body.text, old.body.path], ["text", "one\n", "a.md"]);

  // Another vault's device reads none of it.
  const b = new RawDevice(app.url, await app.pair("other"));
  await b.join();
  assert.deepEqual((await ask(app.url, "conflicts", b.paired.token)).body.conflicts, []);
  assert.equal((await ask(app.url, `history?file=${file}`, b.paired.token)).status, 404);
  const foreign = await ask(app.url, `version?revision=${versions[1]?.revision}`, b.paired.token);
  assert.equal(foreign.status, 404);

  // No token, a wrong one, a wrong method, a wrong query.
  assert.equal((await ask(app.url, "conflicts", null)).status, 401);
  assert.equal((await ask(app.url, "conflicts", `itsyncs_${"x".repeat(43)}`)).status, 401);
  assert.equal((await ask(app.url, "name", a.paired.token)).status, 405);
  const posted = await ask(app.url, "history", a.paired.token, { method: "POST", body: { file } });
  assert.equal((posted.body.versions as unknown[]).length, 2, "a POST asks the same");
  assert.equal((await ask(app.url, "history?file=a/../b", a.paired.token)).status, 400);
  assert.equal((await ask(app.url, "history?file=x&limit=500", a.paired.token)).status, 400);
  assert.equal((await ask(app.url, "anything", a.paired.token)).status, 404);
  assert.deepEqual((await ask(app.url, "history?file=nothing", a.paired.token)).body, {
    error: "unknown-file",
  });

  // Nothing of it changed the vault.
  const after = await ask(app.url, `history?file=${file}`, a.paired.token);
  assert.equal((after.body.versions as unknown[]).length, 2);
});

test("a device names itself, and only itself", async (t) => {
  const app = await startAdmin(t);
  const a = await app.pair("notes");
  const named = await ask(app.url, "name", a.token, { method: "POST", body: { name: " Phone " } });
  assert.deepEqual(named.body, { kind: "done", name: "Phone" });
  assert.equal(app.storage.admin?.records.deviceNames().get(a.device), "Phone");
  for (const name of ["", " ", "x".repeat(101), "a\u0000b", 5]) {
    const refused = await ask(app.url, "name", a.token, { method: "POST", body: { name } });
    assert.equal(refused.status, 400, JSON.stringify(name));
  }
  assert.equal(app.storage.admin?.records.deviceNames().get(a.device), "Phone");
});

test("contents have a budget for each device", async (t) => {
  const app = await startAdmin(t);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  const made = await a.create("a.md", "one\n");
  const revision = made.result?.revision?.revision;
  const statuses: number[] = [];
  for (let i = 0; i <= DEVICE_CONTENTS_PER_MINUTE; i++) {
    statuses.push((await ask(app.url, `version?revision=${revision}`, a.paired.token)).status);
  }
  assert.deepEqual(statuses.slice(0, DEVICE_CONTENTS_PER_MINUTE), Array(30).fill(200));
  const refused = await ask(app.url, `version?revision=${revision}`, a.paired.token);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "20");
  // Lists have their own budget.
  assert.equal((await ask(app.url, "conflicts", a.paired.token)).status, 200);
});

test("a device lists the live files of its own vault, a page at a time, as the plugin asks", async (t) => {
  const app = await startAdmin(t);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  const texts: Record<string, string> = {
    "b/two.md": "two\n",
    "a.md": "one\n",
    "Straße.md": "street\n",
    "b/three.md": "three, and longer\n",
    "gone.md": "soon deleted\n",
  };
  const made = new Map<string, Awaited<ReturnType<RawDevice["create"]>>>();
  for (const [name, words] of Object.entries(texts)) made.set(name, await a.create(name, words));
  const gone = made.get("gone.md")?.result;
  assert.ok(gone?.file !== undefined && gone.revision !== undefined);
  const removed = await a.push([deleteOperation(gone.file, gone.revision) as never]);
  assert.equal(removed.results[0]?.outcome, "committed");
  // Another vault has a file of its own.
  const b = new RawDevice(app.url, await app.pair("other"));
  await b.join();
  await b.create("theirs.md", "not for A\n");

  const row = (name: string) => ({
    path: name,
    hash: sha256ContentHash(text(texts[name] as string)),
    size: text(texts[name] as string).length,
  });
  const post = (body: unknown, token = a.paired.token) =>
    ask(app.url, "files", token, { method: "POST", body });
  // As the plugin asks: the largest page, and no place to go on from.
  const all = await post({ limit: 2000 });
  assert.equal(all.status, 200);
  assert.deepEqual(all.body, {
    files: ["Straße.md", "a.md", "b/three.md", "b/two.md"].map(row),
    next: null,
  });
  assert.equal(all.headers.get("cache-control"), "no-store");

  // Pages of two, each from where the last one ended.
  const first = await post({ limit: 2 });
  assert.deepEqual(first.body, { files: [row("Straße.md"), row("a.md")], next: "a.md" });
  const second = await post({ limit: 2, after: first.body.next });
  assert.deepEqual(second.body, { files: [row("b/three.md"), row("b/two.md")], next: null });
  const one = await post({ limit: 1, after: "b/three.md" });
  assert.deepEqual(one.body, { files: [row("b/two.md")], next: null });
  assert.deepEqual((await post({ after: "zzz" })).body, { files: [], next: null });
  // A GET asks the same.
  const got = await ask(
    app.url,
    `files?limit=1&after=${encodeURIComponent("a.md")}`,
    a.paired.token,
  );
  assert.deepEqual(got.body, { files: [row("b/three.md")], next: "b/three.md" });

  // The other vault's device gets its own file and none of these.
  const theirs = await post({ limit: 2000 }, b.paired.token);
  assert.deepEqual(
    (theirs.body.files as { path: string }[]).map((file) => file.path),
    ["theirs.md"],
  );

  for (const body of [
    { limit: 0 },
    { limit: 2001 },
    { limit: "2" },
    { limit: 1.5 },
    { after: 5 },
  ]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post({ after: "x".repeat(1025) })).status, 400);
  assert.equal((await ask(app.url, "files", null, { method: "POST", body: {} })).status, 401);
  // Nothing of it changed the vault.
  assert.deepEqual((await post({})).body, all.body);
});

test("each version in a file's history names the device that made it, while that device is paired", async (t) => {
  const app = await startAdmin(t);
  const phone = new RawDevice(app.url, await app.pair("notes"));
  const laptop = new RawDevice(app.url, await app.pair("notes"));
  await phone.join();
  await laptop.join();
  const made = await phone.create("a.md", "one\n");
  const file = String(made.result?.file);
  const first = made.result?.revision;
  assert.ok(first !== undefined);
  const two = text("two\n");
  const edited = await laptop.push([
    editOperation(file, first, await laptop.upload(two), two.length) as never,
  ]);
  assert.equal(edited.results[0]?.outcome, "committed");
  const names = async (): Promise<(string | null)[]> => {
    const history = await ask(app.url, `history?file=${file}`, phone.paired.token);
    assert.equal(history.status, 200);
    return (history.body.versions as { deviceName: string | null }[]).map((v) => v.deviceName);
  };
  // Newest first. Each carries the name it was paired with: the second of a name got a number.
  assert.deepEqual(await names(), ["test device 2", "test device"]);
  // The owner's name for a device, or the device's own, is the one shown.
  await ask(app.url, "name", laptop.paired.token, { method: "POST", body: { name: "Laptop" } });
  assert.deepEqual(await names(), ["Laptop", "test device"]);
  // A device that was removed has no name any more.
  assert.equal(app.storage.tokens.revoke(laptop.paired.device as never), true);
  assert.deepEqual(await names(), [null, "test device"]);
});
