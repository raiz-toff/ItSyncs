/**
 * The devices the page shows, over real HTTP on the real storage: what a row holds, the mark that
 * tells the page something changed, the names a pairing gives, and a device that is connected again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminApp, type RawAnswer, startAdmin } from "./support/admin.js";
import { post } from "./support/app.js";
import { RawDevice } from "./support/raw-device.js";

type Row = Record<string, unknown>;
const rows = (answer: RawAnswer): Row[] => answer.body.devices as Row[];

/** As the plugin pairs: with a code the page made, and what the device says of itself. */
async function pairAs(
  app: AdminApp,
  deviceName: string,
  more: { readonly again?: string; readonly replaces?: string; readonly vault?: string } = {},
): Promise<{ readonly device: string; readonly vault: string; readonly token: string }> {
  const vault = more.vault ?? "notes";
  const made = await app.browser.post("pair", {
    vault,
    ...(more.again === undefined ? {} : { again: more.again }),
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const answer = await post(`${app.url}/pair`, {
    code: made.body.shortCode,
    deviceName,
    platform: "windows",
    pluginVersion: "0.4.2",
    ...(more.replaces === undefined ? {} : { replaces: more.replaces }),
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as { device: string; vault: string; token: string };
}

const mark = async (app: AdminApp): Promise<string> => {
  const answer = await app.browser.get("changes");
  assert.equal(answer.status, 200);
  assert.match(String(answer.body.mark), /^[a-z0-9]+-\d+$/);
  return String(answer.body.mark);
};

test("a paired device that never synced is listed at once, with all the page shows of it", async (t) => {
  const app = await startAdmin(t);
  const before = await mark(app);
  assert.equal(await mark(app), before, "nothing changed, the same mark");
  const paired = await pairAs(app, "Windows computer");
  assert.notEqual(await mark(app), before, "a new device is a change");

  const [row, ...more] = rows(await app.browser.get("devices"));
  assert.deepEqual(more, []);
  assert.equal(row?.device, paired.device);
  assert.equal(row?.vault, "notes");
  assert.equal(row?.name, "Windows computer");
  assert.equal(row?.platform, "windows");
  assert.equal(row?.pluginVersion, "0.4.2");
  assert.equal(typeof row?.pairedAtMs, "number");
  assert.equal(row?.removed, false);
  assert.equal(row?.connectedAgainAs, null);
  assert.equal(row?.state, null, "it has said nothing yet");
  assert.ok(!JSON.stringify(row).includes(paired.token));

  // Its first contact is a change too, and the state the page is then told is new, not kept.
  const seen = await mark(app);
  const device = new RawDevice(app.url, paired as never);
  await device.join();
  assert.notEqual(await mark(app), seen);
  const state = rows(await app.browser.get("devices"))[0]?.state as Row;
  assert.equal(typeof state.lastContactAt, "number");

  // What it made names it in the history too.
  const { result } = await device.create("by the device.md", "x");
  const history = await app.browser.get(`history?file=${String(result?.file)}`);
  const versions = history.body.versions as Row[];
  assert.deepEqual(
    versions.map((row) => [row.origin, row.deviceName]),
    [["device", "Windows computer"]],
  );
});

test("a second device with the same name gets a number, and the owner's names count", async (t) => {
  const app = await startAdmin(t);
  const first = await pairAs(app, "Windows computer");
  const second = await pairAs(app, "Windows computer");
  // The device is told the name, so it shows the same one.
  assert.equal((second as { name?: unknown }).name, "Windows computer 2");
  await pairAs(app, "windows computer ");
  // Another vault has its own names: the page shows the vault beside each one.
  await pairAs(app, "Windows computer", { vault: "other" });
  const names = (): Promise<unknown[]> =>
    app.browser.get("devices").then((answer) =>
      rows(answer)
        .map((row) => `${row.vault} ${row.name}`)
        .sort(),
    );
  assert.deepEqual(await names(), [
    "notes Windows computer",
    "notes Windows computer 2",
    "notes windows computer 3",
    "other Windows computer",
  ]);
  const renamed = await app.browser.post("rename-device", { device: first.device, name: "Desk" });
  assert.equal(renamed.status, 200);
  await pairAs(app, "Desk");
  assert.ok((await names()).includes("notes Desk 2"));
});

test("a device connected again from the page takes its old name, and the old entry says so", async (t) => {
  const app = await startAdmin(t);
  const old = await pairAs(app, "Windows computer");
  await app.browser.post("rename-device", { device: old.device, name: "Study PC" });
  const before = await mark(app);
  const again = await pairAs(app, "Windows computer", { again: old.device });
  assert.notEqual(await mark(app), before);
  const list = rows(await app.browser.get("devices"));
  const older = list.find((row) => row.device === old.device);
  const newer = list.find((row) => row.device === again.device);
  assert.equal(newer?.name, "Study PC", "the owner's name, with no number");
  assert.deepEqual(older?.connectedAgainAs, { device: again.device, name: "Study PC" });
  assert.equal(newer?.connectedAgainAs, null);
  // Removing the older entry leaves the newer one as it is.
  assert.equal((await app.browser.post("remove-device", { device: old.device })).status, 200);
  const left = rows(await app.browser.get("devices"));
  assert.deepEqual(
    left.map((row) => [row.device, row.connectedAgainAs]),
    [[again.device, null]],
  );
  // A device of another vault is no device to connect again here.
  const elsewhere = await pairAs(app, "Phone", { vault: "other" });
  const refused = await app.browser.post("pair", { vault: "notes", again: elsewhere.device });
  assert.equal(refused.status, 400);
});

test("a device that names the device it was before replaces its entry the same way", async (t) => {
  const app = await startAdmin(t);
  const old = await pairAs(app, "Windows computer");
  const again = await pairAs(app, "Windows computer", { replaces: old.device });
  // A name that is no device of this vault changes nothing.
  const other = await pairAs(app, "Windows computer", { replaces: "device-not-there" });
  const list = rows(await app.browser.get("devices"));
  const byDevice = new Map(list.map((row) => [row.device, row]));
  assert.equal(byDevice.get(again.device)?.name, "Windows computer");
  assert.deepEqual(byDevice.get(old.device)?.connectedAgainAs, {
    device: again.device,
    name: "Windows computer",
  });
  assert.equal(byDevice.get(other.device)?.name, "Windows computer 2");
  assert.equal(byDevice.get(other.device)?.connectedAgainAs, null);
});

test("the mark needs a session, and is no secret", async (t) => {
  const app = await startAdmin(t);
  const answer = await post(`${app.url}/api/admin/changes`, {});
  assert.notEqual(answer.status, 200);
  const { body } = await app.browser.get("changes");
  assert.deepEqual(Object.keys(body), ["mark"]);
});
