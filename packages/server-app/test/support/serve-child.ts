/**
 * The server as a process that a test may kill. `node serve-child.js <points>`, with the settings of
 * the command in the environment. With `points` of 0 or more it kills itself at that disk write or
 * transaction, counted from before the storage opens. The delete guard lets every delete through, so
 * a long run is not stopped by it.
 */
import { NodeStoreIo, type StoreIo } from "@obsidockd/server-store";
import { loadConfig } from "#src/config.js";
import { Logger } from "#src/log.js";
import { App } from "#src/server.js";
import { DailyDeleteGuard } from "#src/standins.js";
import { openDiskStorage } from "#src/storage.js";
import { ROOMY } from "./roomy.js";

let pointsLeft = Number(process.argv[2] ?? -1);

function point(): void {
  if (pointsLeft < 0) return;
  if (pointsLeft-- > 0) return;
  process.kill(process.pid, "SIGKILL");
  for (;;);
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
const app = new App({
  config,
  storage,
  log,
  onCrash: () => end(70),
  guard: new DailyDeleteGuard(Date.now, storage.records ?? undefined, Number.MAX_SAFE_INTEGER),
});
process.on("SIGTERM", () => void app.stop().then(() => end(0)));
await app.start();
