/**
 * The server as a process that a test may kill. `node serve-child.js <points> [<where>]`, with the
 * settings of the command in the environment. With `points` of 0 or more it kills itself at that disk
 * write or transaction, counted from before the storage opens. The delete guard lets every delete
 * through, so a long run is not stopped by it.
 *
 * `where` counts only some moments instead: `group` the commits made in a group (so it dies between
 * two commits of one push, before their flush), `flush` the flushes that end a group (it dies with
 * a whole group written and not flushed), `plain` the plain files written after a group (it dies
 * with the commits durable and plain files still to write).
 */
import { NodeStoreIo, type StoreIo } from "@obsidockd/server-store";
import { loadConfig } from "#src/config.js";
import { Logger } from "#src/log.js";
import { App } from "#src/server.js";
import { DailyDeleteGuard } from "#src/standins.js";
import { openDiskStorage } from "#src/storage.js";
import { ROOMY } from "./roomy.js";

let pointsLeft = Number(process.argv[2] ?? -1);
const where = process.argv[3] ?? "any";

function die(): void {
  if (pointsLeft < 0) return;
  if (pointsLeft-- > 0) return;
  process.kill(process.pid, "SIGKILL");
  for (;;);
}

function point(): void {
  if (where === "any") die();
}

/** A point before each call that changes the disk. */
function pointed(io: StoreIo): StoreIo {
  const before =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A): R => {
      point();
      return call(...args);
    };
  return {
    kind: (name) => io.kind(name),
    size: (name) => io.size(name),
    stamp: (name) => io.stamp(name),
    identity: (name) => io.identity(name),
    list: (name) => io.list(name),
    digest: (name) => io.digest(name),
    readRange: (name, offset, length) => io.readRange(name, offset, length),
    mkdir: before((name) => io.mkdir(name)),
    removeDirectory: before((name) => io.removeDirectory(name)),
    write: before((name, bytes) => io.write(name, bytes)),
    join: before((parts, to, bytes, after) => io.join(parts, to, bytes, after)),
    rename: before((from, to) => io.rename(from, to)),
    remove: before((name) => io.remove(name)),
    flushFile: before((name) => io.flushFile(name)),
    flushDirectory: before((name) => io.flushDirectory(name)),
    // The flushes asked for together: a point before each batch, and one after it, where every file
    // of the batch is flushed and none is recorded yet.
    flushFiles: async (names) => {
      point();
      await io.flushFiles?.(names);
      point();
    },
    renameOnly: before((from, to) => io.renameOnly?.(from, to)),
    flushNames: async (names) => {
      point();
      await io.flushNames?.(names);
      point();
    },
  };
}

const config = loadConfig(process.env);
const log = new Logger(config.logLevel);
const storage = openDiskStorage({
  directory: config.dataDir,
  log,
  io: pointed(new NodeStoreIo(config.dataDir)),
  transactionPoint: point,
  diskSpace: () => ROOMY,
});
const end = (code: number): void => process.exit(code);
const { grouping } = storage;
/** True while commits were made in a group and their flush has not come. */
let inGroup = false;
const counted: typeof storage =
  grouping === undefined || where === "any"
    ? storage
    : {
        ...storage,
        grouping: {
          commit: (transaction, durability) => {
            if (durability === "grouped") {
              if (where === "group" && inGroup) die();
              inGroup = true;
            }
            return grouping.commit(transaction, durability);
          },
          get unflushed() {
            return grouping.unflushed;
          },
          flush: () => {
            if (where === "flush" && grouping.unflushed) die();
            inGroup = false;
            grouping.flush();
          },
          applyPlainFile: (step) => {
            if (where === "plain") die();
            return grouping.applyPlainFile(step);
          },
        },
      };
const app = new App({
  config,
  storage: counted,
  log,
  onCrash: () => end(70),
  guard: new DailyDeleteGuard(Date.now, storage.records ?? undefined, Number.MAX_SAFE_INTEGER),
});
process.on("SIGTERM", () => void app.stop().then(() => end(0)));
await app.start();
