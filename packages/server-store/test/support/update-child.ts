/**
 * A server that starts on a data folder and is killed inside the update of it.
 * `node update-child.js <directory> <moment>` ends itself, as a power cut to the process would, the
 * first time the update reaches the moment. With another word it opens the folder and says `opened`.
 */
import { writeSync } from "node:fs";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import { SqliteServerStore } from "#src/store.js";

const [directory, moment] = process.argv.slice(2) as [string, string];

const store = SqliteServerStore.open({
  directory,
  paths: new ScriptedPathPolicy(),
  diskSpace: () => ({ free: 2 ** 40, total: 2 ** 41 }),
  updatePoint: ({ at }) => {
    if (at !== moment) return;
    process.kill(process.pid, "SIGKILL");
    for (;;);
  },
});
writeSync(1, "opened\n");
store.close();
