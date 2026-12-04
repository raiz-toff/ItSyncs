/**
 * The vault's files as a list for the plugin's first-sync preview (specs/008-first-vault, part 2;
 * request R8 of specs/005-plugin-safety): read-only, page by page by path, one vault. The route is
 * the one of `device-api.ts`; its exact shape is tested in `device-api.test.ts`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256ContentHash } from "@obsidockd/protocol";
import { startAdmin } from "./support/admin.js";
import { deleteOperation, RawDevice } from "./support/raw-device.js";

async function ask(
  url: string,
  token: string | null,
  body: unknown = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const answer = await fetch(`${url}/device/files`, {
    method: "POST",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return {
    status: answer.status,
    body: JSON.parse(await answer.text()) as Record<string, unknown>,
  };
}

const hashOf = (text: string): string => sha256ContentHash(new TextEncoder().encode(text));

test("a device lists its vault's live files page by page before its first sync", async (t) => {
  const app = await startAdmin(t);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  await a.create("a.md", "one\n");
  await a.create("b/c.md", "two two\n");
  const gone = await a.create("gone.md", "three\n");
  await a.create("d.md", "four\n");
  const removed = await a.push([
    deleteOperation(String(gone.result?.file), gone.result?.revision as never),
  ]);
  assert.equal(removed.results[0]?.outcome, "committed");

  // A new device that has not begun its first sync reads the list.
  const paired = await app.pair("notes");
  const first = await ask(app.url, paired.token, { limit: 2 });
  assert.equal(first.status, 200);
  const firstFiles = first.body.files as { path: string; hash: string; size: number }[];
  assert.equal(firstFiles.length, 2);
  assert.equal(typeof first.body.next, "string");

  // The walk goes on by path: a file added meanwhile after the last path read is in it.
  await a.create("late.md", "late\n");
  const second = await ask(app.url, paired.token, { limit: 2, after: first.body.next });
  assert.equal(second.status, 200);
  assert.equal(second.body.next, null);
  const all = [...firstFiles, ...(second.body.files as typeof firstFiles)];
  assert.deepEqual(
    all.map((file) => [file.path, file.hash, file.size]),
    [
      ["a.md", hashOf("one\n"), 4],
      ["b/c.md", hashOf("two two\n"), 8],
      ["d.md", hashOf("four\n"), 5],
      ["late.md", hashOf("late\n"), 5],
    ],
  );

  // Reading the list changed nothing for the device: its first sync begins and ends as usual.
  const b = new RawDevice(app.url, paired);
  await b.join();
  assert.ok(b.cursor !== null);
});

test("the list refuses a stranger and a bad page, and another vault's files are never in it", async (t) => {
  const app = await startAdmin(t);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  await a.create("private.md", "mine\n");

  assert.equal((await ask(app.url, null)).status, 401);
  assert.equal((await ask(app.url, "not-a-token")).status, 401);
  const paired = await app.pair("notes");
  for (const body of [{ limit: 0 }, { limit: 2_001 }, { limit: "x" }, { after: 7 }]) {
    const answer = await ask(app.url, paired.token, body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(answer.body.error, "malformed");
  }
  const get = await fetch(`${app.url}/device/files?limit=5`, {
    headers: { authorization: `Bearer ${paired.token}` },
  });
  assert.equal(get.status, 200);
  assert.deepEqual(
    ((await get.json()) as { files: { path: string }[] }).files.map((file) => file.path),
    ["private.md"],
  );

  // A device of the other vault sees an empty list.
  const other = await app.pair("other");
  const empty = await ask(app.url, other.token);
  assert.deepEqual(empty.body, { files: [], next: null });
});
