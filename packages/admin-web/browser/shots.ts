/**
 * Pictures of the page, to look at. They are written into the folder that is named, and nowhere else:
 *
 *   node packages/admin-web/dist/browser/shots.js <folder>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { goTo, startDemo } from "./drive.js";
import { OPENED, type Place } from "./places.js";

const folder = process.argv[2];
if (folder === undefined) throw new Error("name the folder for the pictures");

const SETS = [
  "petrol-ice",
  "obsidian-glass",
  "slate-indigo",
  "neutral-grey",
  "warm-paper",
  "fog-lamp",
];
const WIDTHS = [375, 768, 1280, 1600];
const HEIGHT: Readonly<Record<number, number>> = { 375: 812, 768: 1024, 1280: 900, 1600: 1000 };

const at = (name: string, scene: string, page: string): Place => ({ name, scene, page, steps: [] });

const SAMPLE: readonly Place[] = [
  at("overview", "needs", "overview"),
  at("decisions", "needs", "decisions"),
  at("conflict", "needs", "conflicts/conflict-1"),
  at("settings", "needs", "settings"),
];

const MORE: readonly Place[] = [
  at("overview-fine", "fine", "overview"),
  at("overview-empty", "empty", "overview"),
  at("overview-paused", "paused: restore-suspected", "overview"),
  at("devices", "needs", "devices"),
  at("devices-1000", "thousand", "devices"),
  at("vaults", "needs", "vaults"),
  at("history", "fine", "history/file-0"),
  at("deleted", "fine", "deleted"),
  at("deleted-1000", "thousand", "deleted"),
  at("alerts", "needs", "alerts"),
  at("health", "needs", "health"),
  at("long-names", "long", "decisions"),
  at("loading", "loading", "overview"),
  at("offline", "offline", "overview"),
  at("failed", "failed", "overview"),
  at("not-offered", "not offered", "overview"),
  at("first-start", "first start", "overview"),
  at("sign-in", "signed out", "overview"),
  at("save-codes", "save codes", "overview"),
  at("settings-few-codes", "few codes", "settings"),
  ...OPENED.filter((p) =>
    [
      "recovery codes to save",
      "a forgotten password",
      "a code from the server",
      "new recovery codes",
      "device details",
      "remove a device",
      "remove a device, waiting",
      "add a device, code",
      "deletes, some chosen",
      "delete, second step",
      "keep the file",
      "how to add a vault",
      "storage, disk low",
      "storage, disk full",
      "health, backup by hand",
      "deleted files, some selected",
      "deleted files, restored",
      "deleted files, none",
      "find",
    ].includes(p.name),
  ),
];

const demo = await startDemo();
mkdirSync(folder, { recursive: true });

async function take(
  place: Place,
  width: number,
  dark: boolean,
  set: string,
  more = "",
): Promise<void> {
  const look = { width, height: HEIGHT[width] ?? 900, dark, touch: width < 1000 };
  const { page } = await demo.browser.page();
  await page.look(look);
  await page.open(demo.url("fine", "overview"));
  await page.run(
    `localStorage.setItem("itsyncs-appearance", JSON.stringify({ set: "${set}", motion: "reduce" }))`,
  );
  await goTo(page, demo, place, look, more);
  await new Promise((r) => setTimeout(r, 120));
  const name = `${place.name.replace(/[^\w]+/g, "-")}_${set}_${dark ? "dark" : "light"}_${width}${more === "" ? "" : "_rtl"}.png`;
  writeFileSync(path.join(folder as string, name), await page.shot());
  await page.send("Page.close").catch(() => undefined);
}

for (const dark of [false, true]) {
  for (const width of WIDTHS) {
    for (const set of SETS) for (const place of SAMPLE) await take(place, width, dark, set);
    if (width !== 1600) for (const place of MORE) await take(place, width, dark, "fog-lamp");
  }
}
for (const width of [375, 1280]) {
  await take(SAMPLE[0] as Place, width, false, "fog-lamp", "&dir=rtl");
  await take(SAMPLE[1] as Place, width, false, "fog-lamp", "&dir=rtl");
}
await demo.stop();
