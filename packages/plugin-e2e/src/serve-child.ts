/** The server as a process whose delete guard lets every delete through, for a test with many. */
import { App, DailyDeleteGuard, Logger, loadConfig, openDiskStorage } from "@obsidockd/server-app";
import { NoteMerge } from "@obsidockd/sync-rules";

const config = loadConfig(process.env);
const log = new Logger(config.logLevel);
const storage = openDiskStorage({ directory: config.dataDir, log });
const app = new App({
  config,
  storage,
  log,
  onCrash: () => process.exit(70),
  guard: new DailyDeleteGuard(Date.now, storage.records ?? undefined, Number.MAX_SAFE_INTEGER),
  merge: new NoteMerge(),
});
await app.start();
