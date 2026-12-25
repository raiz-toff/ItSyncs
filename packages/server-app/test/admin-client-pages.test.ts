/**
 * The page's own client against this server, for what spec 007 added: deleted files and their
 * restore, the space of vaults, and one side of a conflict. The contract, from both sides.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminApp, PASSWORD, startAdmin } from "./support/admin.js";
import { plainFiles } from "./support/disk.js";
import { deleteOperation, RawDevice } from "./support/raw-device.js";

interface Deleted {
  readonly id: string;
  readonly path: string;
  readonly base: string;
  readonly deletedAt: number | null;
  readonly deviceName: string | null;
  readonly sizeBytes: number | null;
  readonly restorable: boolean;
}
interface Read<T> {
  readonly kind: "ok" | "no-answer" | "not-offered";
  readonly value?: T;
}
/** What is used of `AdminClient`. The page is for a browser, and has the types of one. */
interface Client {
  getSnapshot(): {
    readonly phase: string;
    // biome-ignore lint/suspicious/noExplicitAny: the page's facts, read here as a test reads JSON
    readonly facts: any;
  };
  refresh(): Promise<void>;
  signIn(password: string): Promise<{ readonly kind: string }>;
  offers(kind: string): boolean;
  act(
    command: Record<string, unknown>,
  ): Promise<{ readonly kind: string; readonly reason?: string }>;
  storage(): Promise<
    Read<{
      readonly vaults: readonly Record<string, number | string>[];
      readonly disk: { readonly free: number; readonly state: string } | null;
    }>
  >;
  deleted(
    vault: string,
    find: string,
    sort: string,
    after: string | null,
  ): Promise<
    Read<{
      readonly files: readonly Deleted[];
      readonly next: string | null;
      readonly total: number;
      readonly serving: boolean;
    }>
  >;
  restoreDeleted(
    vault: string,
    files: readonly Pick<Deleted, "id" | "base" | "path">[],
    told?: (done: number) => void,
  ): Promise<
    readonly {
      readonly id: string;
      readonly path: string | null;
      readonly kind: string;
      readonly restoredAs: string | null;
      readonly reason: string | null;
    }[]
  >;
  keepConflict(
    id: string,
    side: "file" | "copy",
  ): Promise<{ readonly kind: string; readonly outcome?: string; readonly reason?: string }>;
}
type ClientClass = new (
  base: string,
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
) => Client;

const file = new URL("../../../admin-web/dist/src/data/http.js", import.meta.url).href;
const { HttpAdminClient } = (await import(file)) as { HttpAdminClient: ClientClass };

/** The page's client with a browser's cookies and origin, signed in. */
async function page(app: AdminApp): Promise<{ client: Client; asked: string[] }> {
  let cookie: string | null = null;
  const asked: string[] = [];
  const client = new HttpAdminClient(`${app.url}/`, async (to, init = {}) => {
    asked.push(`${init.method ?? "GET"} ${to.slice(app.url.length).split("?")[0]}`);
    const answer = await fetch(to, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        ...(cookie === null ? {} : { cookie }),
        ...(init.method === "POST" ? { origin: new URL(app.url).origin } : {}),
      },
    });
    for (const line of answer.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      cookie = pair.endsWith("=") ? null : pair;
    }
    return answer;
  });
  assert.equal((await client.signIn(PASSWORD)).kind, "done");
  return { client, asked };
}

async function device(app: AdminApp): Promise<RawDevice> {
  const made = new RawDevice(app.url, await app.pair("notes"));
  await made.join();
  return made;
}

/** Creates a file and deletes it again. From the 21st of a day on, the delete waits for the owner. */
async function deleted(of: RawDevice, at: string, text: string): Promise<string> {
  const { result } = await of.create(at, text);
  assert.ok(result?.file && result.revision);
  const pushed = await of.push([deleteOperation(result.file, result.revision)]);
  return `${pushed.results[0]?.outcome}`;
}

test("the page lists deleted files, restores many in turns, and is told what came back where", async (t) => {
  // Without backup and export, so the page is seen to show no button for them.
  const app = await startAdmin(t, { adminData: null });
  const { client, asked } = await page(app);
  // The save-codes step is another screen's. What the page reads and sends is the same.
  assert.ok(["ready", "save-codes"].includes(client.getSnapshot().phase));
  for (const kind of [
    "storage",
    "deleted-files",
    "keep-conflict",
    "create-vault",
    "rename-vault",
    "server-address",
  ]) {
    assert.equal(client.offers(kind), true, kind);
  }
  for (const kind of ["backup-now", "export-vault"]) {
    assert.equal(client.offers(kind), false, kind);
  }
  assert.deepEqual(await client.act({ kind: "backup-now" }), {
    kind: "refused",
    reason: "not-implemented",
  });

  const a = await device(app);
  const total = 45;
  const outcomes: string[] = [];
  for (let i = 0; i < total; i++) {
    outcomes.push(await deleted(a, `old/${String(i).padStart(2, "0")}.md`, `text ${i}`));
  }
  // The delete guard held those after the 20th. The owner accepts them on the page.
  assert.equal(outcomes.filter((outcome) => outcome === "delete-held").length, total - 20);
  await client.refresh();
  const holds = client.getSnapshot().facts.server.holds as { holdId: string }[];
  assert.equal(holds.length, total - 20);
  for (const hold of holds) {
    assert.equal((await client.act({ kind: "accept-hold", target: hold.holdId })).kind, "done");
  }
  await a.create("old/07.md", "another file took this place");
  await client.refresh();

  const listed = await client.deleted("notes", "", "name", null);
  assert.equal(listed.kind, "ok");
  assert.equal(listed.value?.total, total);
  assert.equal(listed.value?.serving, true);
  assert.equal(listed.value?.next, null);
  const files = listed.value?.files ?? [];
  assert.equal(files.length, total);
  const [first] = files;
  assert.deepEqual(
    [first?.path, first?.sizeBytes, first?.restorable, typeof first?.deletedAt],
    ["old/00.md", 6, true, "number"],
  );
  assert.match(first?.deviceName ?? "", /^test device/);
  assert.equal((await client.deleted("notes", "OLD/4", "newest", null)).value?.total, 5);
  assert.equal((await client.deleted("nope", "", "newest", null)).kind, "no-answer");

  // 45 files are more than one request takes: the client sends them in turns and counts them.
  const told: number[] = [];
  const before = asked.length;
  const results = await client.restoreDeleted("notes", files, (done) => told.push(done));
  assert.deepEqual(told, [40, 45]);
  assert.equal(
    asked.slice(before).filter((line) => line === "POST /api/admin/restore-deleted").length,
    2,
  );
  assert.equal(results.length, total);
  const elsewhere = results.filter((result) => result.kind === "restored-elsewhere");
  assert.deepEqual(
    elsewhere.map((result) => result.path),
    ["old/07.md"],
  );
  assert.ok(results.every((result) => result.kind !== "not-restored"));
  const now = plainFiles(app.directory);
  assert.equal(now.size, total + 1);
  assert.equal(now.get("old/07.md"), "another file took this place");
  assert.equal(now.get(String(elsewhere[0]?.restoredAs)), "text 7");
  assert.equal((await client.deleted("notes", "", "newest", null)).value?.total, 0);

  // Asked again with what the page showed before: nothing is done twice, and each says why.
  const again = await client.restoreDeleted("notes", files.slice(0, 2));
  assert.deepEqual(
    again.map((result) => [result.kind, result.reason]),
    [
      ["not-restored", "not-deleted"],
      ["not-restored", "not-deleted"],
    ],
  );
  assert.equal(app.crashes.count, 0);
});

test("the page shows what each vault keeps, and how full the disk is", async (t) => {
  const app = await startAdmin(t);
  const { client } = await page(app);
  const a = await device(app);
  await a.create("a.md", "12345");
  await deleted(a, "b.md", "123");
  await client.refresh();
  const answer = await client.storage();
  assert.equal(answer.kind, "ok");
  const notes = answer.value?.vaults.find((vault) => vault.vault === "notes");
  assert.deepEqual(notes, {
    vault: "notes",
    files: 1,
    fileBytes: 5,
    deletedFiles: 1,
    keptBytes: 8,
    keptForFiles: 5,
    keptForDeleted: 3,
    keptForHistory: 0,
  });
  assert.equal(answer.value?.disk?.state, "ok");
  const { facts } = client.getSnapshot();
  assert.equal(facts.disk.state, "ok");
  assert.equal(facts.disk.stopsAt * 2, facts.disk.warnsAt);
  assert.equal(facts.settings.keepsEveryVersion, true);
  const check = facts.server.checks.find((one: { id: string }) => one.id === "disk-space");
  assert.match(check.found, /^[\d.]+ [KMGT]B free of [\d.]+ [KMGT]B\.$/);
  assert.deepEqual(
    facts.server.checks.map((one: { id: string }) => one.id),
    ["disk-space", "https"],
    "a check the server never makes is not listed",
  );
});

test("the page keeps one side of a conflict, naming the versions it showed", async (t) => {
  const app = await startAdmin(t);
  const { client } = await page(app);
  const a = await device(app);
  const b = await device(app);
  await a.create("same.md", "from a");
  await b.create("same.md", "from b");
  // Before the page has loaded the conflict it has no versions to name, and sends nothing.
  assert.deepEqual(await client.keepConflict("unknown", "file"), {
    kind: "refused",
    reason: "base-required",
  });
  await client.refresh();
  const [conflict] = client.getSnapshot().facts.conflicts;
  assert.equal(conflict.path, "same.md");
  assert.match(conflict.deviceName, /^test device/);

  // Another file changes meanwhile: the two of the conflict are as the page showed them.
  await a.create("other.md", "x");
  assert.deepEqual(await client.keepConflict(conflict.id, "copy"), {
    kind: "done",
    outcome: "kept",
  });
  assert.deepEqual([...plainFiles(app.directory)].sort(), [
    ["other.md", "x"],
    ["same.md", "from b"],
  ]);
  assert.deepEqual(client.getSnapshot().facts.conflicts, []);
  // The conflict is gone from what the page shows, so a second try sends nothing.
  assert.deepEqual(await client.keepConflict(conflict.id, "file"), {
    kind: "refused",
    reason: "base-required",
  });
  const gone = await client.deleted("notes", "", "newest", null);
  assert.deepEqual(
    gone.value?.files.map((one) => one.path),
    [conflict.copyPath],
    "the conflict copy is under Deleted files",
  );
  assert.equal(app.crashes.count, 0);
});
