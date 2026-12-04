/**
 * How this server was started, and the commands that fit it. The page shows a command to its owner in
 * four places: the first start, a forgotten password, the steps of an update, and the backup. A command that
 * does not fit how the server runs fails, so the server says which one fits.
 *
 * The signal is the setting `ITSYNCS_RUNS_IN`. The image sets it to `docker` (its Dockerfile), the
 * try sets it to `try` (tools/try/server.mjs), and without it the server was started directly.
 */
import { homedir } from "node:os";
import path from "node:path";

export const RUNS_IN = ["docker", "try", "direct"] as const;
export type RunsIn = (typeof RUNS_IN)[number];

export const isRunsIn = (value: string): value is RunsIn =>
  (RUNS_IN as readonly string[]).includes(value);

/** What the try uses when nothing else is named (tools/try/server.mjs). */
export const TRY_PORT = 8080;
export const TRY_FOLDER = "itsyncs-try";

export interface OwnerCommands {
  readonly runsIn: RunsIn;
  /** Prints the setup code of the first start. */
  readonly setupCode: string;
  /** Prints a one-time code for a new password. */
  readonly resetCode: string;
  /** Makes a backup of everything while the server runs. */
  readonly backup: string;
  /** Starts the server of a try again. Null: the server is not a try. */
  readonly start: string | null;
  /**
   * The try was started with a data folder of its own, and its commands need the same `--data`. The
   * folder is not told here: these commands are shown to a person who is not signed in.
   */
  readonly withData: boolean;
}

interface Where {
  readonly runsIn: RunsIn;
  readonly dataDir: string;
  readonly port: number;
}

export function ownerCommands(config: Where, home: string = homedir()): OwnerCommands {
  const { runsIn } = config;
  if (runsIn === "docker") {
    return {
      runsIn,
      setupCode: "docker exec itsyncs setup-code",
      resetCode: "docker exec itsyncs reset-code",
      backup: "docker exec itsyncs itsyncs backup",
      start: null,
      withData: false,
    };
  }
  if (runsIn === "direct") {
    return {
      runsIn,
      setupCode: "itsyncs setup-code",
      resetCode: "itsyncs reset-code",
      backup: "itsyncs backup",
      start: null,
      withData: false,
    };
  }
  // The try finds its server by the port, and by the data folder where that is not the usual one.
  const port = config.port === TRY_PORT || config.port === 0 ? "" : ` --port ${config.port}`;
  const usual = path.resolve(home, TRY_FOLDER, "data");
  const run = (command: string): string => `node dist/try/server.mjs ${command}${port}`;
  return {
    runsIn,
    setupCode: run("setup-code"),
    resetCode: run("reset-code"),
    backup: run("backup"),
    start: run("start"),
    withData: path.resolve(config.dataDir) !== usual,
  };
}
