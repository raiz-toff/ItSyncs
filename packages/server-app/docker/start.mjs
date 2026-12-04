#!/usr/bin/env node
/**
 * What the image runs. It starts the server in this same process and adds, to the server's log, a few
 * lines in plain words that say what to do next. Nothing else is changed: the signals, the exit code
 * and every log line are the server's own.
 */
import { NEW_SETTING_PREFIX, settingsUnderOneName } from "../dist/src/old-names.js";

// The address under its new name, or under the product's old name while the new one is not set.
const settings = settingsUnderOneName(process.env, NEW_SETTING_PREFIX);
const address = (settings[`${NEW_SETTING_PREFIX}PUBLIC_URL`] ?? "").trim();
const write = process.stdout.write.bind(process.stdout);
let setupCode = null;

function whatNext() {
  if (address === "") {
    return [
      "ItSyncs runs, but it does not know its address yet. Do this now:",
      "",
      "  1. Give this computer an HTTPS address. Step 2 of the guide says how:",
      "     https://github.com/raiz-toff/ItSyncs/blob/main/docs/INSTALL-DOCKER.md",
      "  2. Write the address into compose.yaml, after ITSYNCS_PUBLIC_URL.",
      "  3. Run:  docker compose up -d",
    ];
  }
  if (setupCode !== null) {
    return [
      "ItSyncs runs. Finish the setup now:",
      "",
      `  1. Open ${address} in a browser.`,
      `  2. Type this setup code:  ${setupCode}`,
      "  3. Choose a password. Whoever has it can read every note on this server.",
      "",
      "The code works for 30 minutes. For a new one, run:  docker compose restart",
    ];
  }
  return [
    "ItSyncs runs.",
    "",
    `  Its page:  ${address}`,
    '  To connect a device, open the page and choose "Add a device".',
  ];
}

/** The server writes one line of JSON at a time. A line that is anything else is left alone. */
function watch(line) {
  if (!line.startsWith("{")) return;
  const said = JSON.parse(line);
  if (said.code === "setup-code" && typeof said.setupCode === "string") setupCode = said.setupCode;
  // The setup code follows this line at once, so the words wait for it.
  if (said.code === "listening") {
    setImmediate(() => write(`\n${whatNext().join("\n")}\n\n`));
  }
}

process.stdout.write = (chunk, ...rest) => {
  const done = write(chunk, ...rest);
  try {
    watch(String(chunk));
  } catch {
    // The log line is written already, and that is what counts.
  }
  return done;
};

await import("../dist/src/cli.js");
