/**
 * The words of the plugin (specs/006-words): every code the plugin can show has a plain sentence and
 * a next step, no code is shown outside "Details for support", and no text uses a word the word list
 * rules out. The table of the spec is built here, so it can't say anything the code does not.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BLOCKED_REASONS, REJECTION_CODES } from "@obsidockd/protocol";
import { CHOICE, ITEM, type LabelledText, MORE, REJECTED_WHY } from "#src/device/text.js";
import {
  activityModel,
  activityView,
  type Clock,
  CONFLICT,
  CORE_MESSAGE_CODES,
  conflictListView,
  connectionTestModel,
  DEVICE,
  dayText,
  exactTime,
  FOLDERS,
  FULL_CHECK_REASONS,
  HISTORY,
  HOST_MESSAGE_CODES,
  historyFailedView,
  historyWaitView,
  NEXT_STEPS,
  needsYouModel,
  notHereModel,
  noticeModel,
  PAIRING_BUSY,
  PAIRING_PROBLEMS,
  PAUSE_REASONS,
  pairingModel,
  panelModel,
  panelView,
  RETRY_TEXT,
  SERVER_SAYS,
  statusModel,
  textOf,
  type VElement,
  WANTED_MESSAGE_CODES,
} from "#src/index.js";
import {
  auditTree,
  deviceScenes,
  FAKE_CLOCK,
  FAKE_PAIRING,
  fakeBlocked,
  fakeEvent,
  fakeExclusion,
  fakeFacts,
  fakeHeld,
  fakeMissing,
  fakeStatus,
  spokenText,
} from "#src/testing/index.js";
import { PACKAGE, readSource } from "./helpers.js";

const FILE = "notes/plan.md";

/** One line of the table: the code, and what a person reads for it. */
interface Row {
  readonly group: string;
  readonly code: string;
  readonly title: string;
  readonly text: string;
  /** Empty for an ordinary event, which asks for nothing. */
  readonly next: string;
  /** True for a line of ordinary syncing, which is no problem and shows no notice. */
  readonly calm?: boolean;
}

const UNKNOWN = "a code this version does not know";

function stateRow(group: string, code: string, text: LabelledText): Row {
  return { group, code, title: text.label, text: `${text.what} ${text.safe}`, next: text.todo };
}

/** The last sentence says what to do. The sentences before say what happened and what is kept. */
function split(text: string): { readonly text: string; readonly next: string } {
  const sentences = text.split(/(?<=[.?]"?)\s+(?=[A-Z"])/);
  // One sentence alone is an ordinary event: it says what happened, and asks for nothing.
  if (sentences.length < 2) return { text, next: "" };
  return { text: sentences.slice(0, -1).join(" "), next: sentences.at(-1) ?? "" };
}

function statusRows(): Row[] {
  const group = "Sync status";
  const error = (nextStep: string, lastErrorCode: string | null = null) =>
    statusModel(fakeFacts({ status: fakeStatus("error", { nextStep, lastErrorCode }) }));
  return [
    stateRow(group, "not-connected", statusModel(fakeFacts({ connected: false }))),
    stateRow(group, "starting", statusModel(fakeFacts({ status: null }))),
    ...(["synced", "syncing", "offline"] as const).map((state) =>
      stateRow(group, state, statusModel(fakeFacts({ status: fakeStatus(state) }))),
    ),
    ...NEXT_STEPS.map((step) => stateRow(group, step, error(step))),
    stateRow(group, "pair-again, identity-conflict", error("pair-again", "identity-conflict")),
    stateRow(group, UNKNOWN, error("later-step")),
    ...FULL_CHECK_REASONS.map((reason) =>
      stateRow(
        group,
        `check of all files: ${reason}`,
        statusModel(
          fakeFacts({
            status: fakeStatus("syncing"),
            host: { fullCheck: { reason, done: 1, total: 2 } },
          }),
        ),
      ),
    ),
    ...PAUSE_REASONS.map((pauseReason) =>
      stateRow(
        group,
        `wait-for-owner: ${pauseReason}`,
        statusModel(
          fakeFacts({
            status: fakeStatus("error", { nextStep: "wait-for-owner" }),
            host: { pauseReason },
          }),
        ),
      ),
    ),
    ...SERVER_SAYS.map((serverSays) =>
      stateRow(
        group,
        `server says: ${serverSays}`,
        statusModel(fakeFacts({ status: fakeStatus("offline"), host: { serverSays } })),
      ),
    ),
    stateRow(
      group,
      "disk-full",
      statusModel(
        fakeFacts({
          host: { diskFull: { sources: ["vault"], sinceMs: 0, neededBytes: null, trying: false } },
        }),
      ),
    ),
  ];
}

function itemRows(): Row[] {
  const group = "Items";
  const first = (facts: Parameters<typeof needsYouModel>[0]): LabelledText => {
    const [item] = needsYouModel(facts).items;
    assert.ok(item !== undefined);
    return item;
  };
  const blocked = BLOCKED_REASONS.map((reason) =>
    stateRow(group, reason, first(fakeFacts({ blocked: [fakeBlocked(reason, FILE)] }))),
  );
  const refused = fakeBlocked("path-rejected", FILE);
  const missing = fakeMissing(FILE);
  return [
    ...blocked,
    stateRow(
      group,
      "local-obstacle, at the new place",
      first(fakeFacts({ blocked: [fakeBlocked("local-obstacle", FILE, "notes/new.md")] })),
    ),
    stateRow(group, "path-rejected: outside-synced-set", ITEM.outside(FILE)),
    ...Object.keys(REJECTED_WHY).map((reason) =>
      stateRow(group, `path-rejected: ${reason}`, ITEM.rejected(FILE, reason)),
    ),
    stateRow(group, `blocked: ${UNKNOWN}`, ITEM.unknownBlocked(FILE)),
    stateRow(group, "held-local", first(fakeFacts({ held: [fakeHeld(FILE)] }))),
    stateRow(group, "held-local, ten or more", ITEM.heldMany(12)),
    stateRow(group, "missing", first(fakeFacts({ missing: [missing] }))),
    stateRow(
      group,
      "missing: move-refused",
      needsYouModel(fakeFacts({ blocked: [refused], missing: [missing] })).items[1] as LabelledText,
    ),
    stateRow(
      group,
      "missing: excluded",
      first(fakeFacts({ missing: [missing], exclusions: [fakeExclusion("excluded", FILE)] })),
    ),
    stateRow(group, "delete-held", first(fakeFacts({ missing: [fakeMissing(FILE, "hold-1")] }))),
    stateRow(group, "delete-held, ten or more", ITEM.deleteHeldMany(12)),
    ...(["quarantine", "placeholder", "excluded"] as const).map((kind) => {
      const [item] =
        notHereModel(fakeFacts({ exclusions: [fakeExclusion(kind, FILE)] }))?.items ?? [];
      assert.ok(item !== undefined);
      return stateRow(group, `not on this device: ${kind}`, item);
    }),
  ];
}

function activityRows(): Row[] {
  const group = "Activity";
  const row = (code: string, over: Parameters<typeof fakeEvent>[1] = {}, name = code): Row => {
    const line = activityModel([fakeEvent(code, over)], FAKE_CLOCK).days[0]?.rows[0];
    assert.ok(line !== undefined);
    return {
      group,
      code: name,
      title: line.title,
      ...split(line.text),
      calm: line.tone === "quiet",
    };
  };
  return [
    ...[...CORE_MESSAGE_CODES, ...WANTED_MESSAGE_CODES, ...HOST_MESSAGE_CODES].map((code) =>
      row(code),
    ),
    row("held-item", { reason: "not-confirmed" }, "held-item: not-confirmed"),
    row("missing-item", { reason: "move-refused" }, "missing-item: move-refused"),
    row("missing-item", { reason: "excluded" }, "missing-item: excluded"),
    ...Object.keys(RETRY_TEXT).map((reason) =>
      row("retry-later", { reason }, `retry-later: ${reason}`),
    ),
    row("later-code", {}, UNKNOWN),
  ];
}

function pairingRows(): Row[] {
  const kept = "Nothing on this device was changed.";
  return PAIRING_PROBLEMS.map((problem) => {
    const vm = pairingModel({ ...FAKE_PAIRING, problem });
    const text = vm.problem ?? vm.fields.find((f) => f.problem !== null)?.problem ?? "";
    const at = text.indexOf(kept);
    assert.ok(at > 0, `${problem} says that nothing was changed`);
    return {
      group: "Connecting",
      code: problem,
      title: "",
      text: text.slice(0, at + kept.length),
      next: text.slice(at + kept.length).trim(),
    };
  });
}

function otherRows(): Row[] {
  const test = connectionTestModel({
    answers: "failed",
    secure: "failed",
    ourServer: "failed",
    versions: "failed",
  });
  const one = (group: string, code: string, text: string): Row => ({
    group,
    code,
    title: "",
    ...split(text),
  });
  return [
    ...test.steps.map((step, i) => ({
      group: "Connection test",
      code: ["answers", "secure", "our-server", "versions"][i] ?? "",
      title: `${step.name}: Does not work`,
      ...split(step.todo ?? ""),
    })),
    one("History", "offline", HISTORY.offline),
    one("History", "not-supported", HISTORY.notSupported),
    one("History", "refused", HISTORY.refused),
    one("History", "not-synced", HISTORY.notSynced(FILE)),
    one("History", "no-note", HISTORY.noNote),
    one("History", "restore: not-text", HISTORY.notText),
    one("History", "restore: not-here", HISTORY.notHere),
    one("History", "restore: waits", HISTORY.waits),
    one("History", "restore: changed", HISTORY.changed(FILE)),
    one("Choices", "remove: not-confirmed", CHOICE.notConfirmed),
    one("Choices", "remove: needs-server", CHOICE.needsServer),
    one("Choices", "keep one: not-confirmed", CONFLICT.notConfirmed),
    one("Choices", "keep one: changed", CONFLICT.changed),
    one("Choices", "keep one: open-in-editor", CONFLICT.openInEditor(FILE)),
    one("Choices", "keep one: not-text", CONFLICT.notText),
    one("Choices", "keep one: stale", CONFLICT.stale(FILE)),
    one("Choices", "rename device: offline", DEVICE.nameOffline),
    one("Choices", "rename device: not-supported", DEVICE.nameNotSupported),
    one("Choices", "rename device: refused", DEVICE.nameRefused),
    one("Choices", "skip folder: not-skippable", FOLDERS.notSkippable),
  ];
}

const allRows = (): Row[] => [
  ...statusRows(),
  ...itemRows(),
  ...activityRows(),
  ...pairingRows(),
  ...otherRows(),
];

const cell = (text: string): string => text.replaceAll("|", "\\|");

function table(rows: readonly Row[]): string {
  const out: string[] = [];
  let group = "";
  for (const row of rows) {
    if (row.group !== group) {
      group = row.group;
      out.push("", `### ${group}`, "", "| Code | Title | Text | Next step |", "|---|---|---|---|");
    }
    out.push(
      `| \`${row.code}\` | ${cell(row.title)} | ${cell(row.text)} | ${cell(row.next === "" ? "(an ordinary event: nothing to do)" : row.next)} |`,
    );
  }
  return `${out.join("\n").trim()}\n`;
}

const START = "<!-- table: start (built by packages/ui/test/words.test.ts) -->";
const END = "<!-- table: end -->";
const SPEC = path.join(PACKAGE, "../../specs/006-words/codes.md");

// Every code has words

test("every code the plugin can show has a plain sentence and a next step", () => {
  for (const row of allRows()) {
    const at = `${row.group}: ${row.code}`;
    assert.ok(row.text.length > 20, `${at} says what happened`);
    if (row.calm !== true || row.next !== "") {
      assert.match(row.next, /^[A-Z"].*[.?]$/, `${at} has a next step that is a whole sentence`);
    }
    assert.doesNotMatch(row.next, /^(Sorry|Error|Failed)/, at);
    // "unknown" is the plugin's own word for a refusal it has no name for.
    if (row.code !== UNKNOWN && !row.code.endsWith(UNKNOWN) && row.code !== "unknown") {
      assert.doesNotMatch(`${row.text} ${row.next}`, /does not know/, `${at} has its own words`);
    }
  }
});

test("no sentence shows its code: codes stand under Details for support only", () => {
  const codes = new Set(
    [
      ...NEXT_STEPS,
      ...BLOCKED_REASONS,
      ...REJECTION_CODES,
      ...CORE_MESSAGE_CODES,
      ...WANTED_MESSAGE_CODES,
      ...HOST_MESSAGE_CODES,
      ...PAUSE_REASONS,
      ...SERVER_SAYS,
      ...FULL_CHECK_REASONS,
      ...PAIRING_PROBLEMS,
      ...Object.keys(REJECTED_WHY),
      ...Object.keys(RETRY_TEXT),
      "outside-synced-set",
      "held-local",
      "later-code",
      "later-step",
      // A code of one word may be an ordinary word of a sentence.
    ].filter((code) => code.includes("-")),
  );
  for (const row of allRows()) {
    for (const code of codes) {
      const said = `${row.title} ${row.text} ${row.next}`;
      assert.ok(!said.includes(code), `"${code}" is shown for ${row.group}: ${row.code}`);
    }
  }
  // The same in what is drawn: the panel with every kind of item and every line of activity.
  const facts = fakeFacts({
    status: fakeStatus("error", { nextStep: "later-step", lastErrorCode: "identity-conflict" }),
    blocked: BLOCKED_REASONS.map((reason, i) => fakeBlocked(reason, `notes/${i}.md`)),
    held: [fakeHeld("notes/old.md")],
    missing: [fakeMissing("notes/gone.md"), fakeMissing("notes/wait.md", "hold-1")],
    exclusions: [fakeExclusion("placeholder", "big.mp4")],
  });
  const events = [...codes].map((code, i) => fakeEvent(code, { id: `e${i}`, reason: code }));
  const drawn: string[] = [];
  let details = 0;
  const visit = (node: VElement): void => {
    const classes = String(node.attrs.class ?? "").split(" ");
    if (classes.includes("itsyncs-details")) {
      details += 1;
      assert.equal(textOf(node.children[0] as VElement), MORE.support, "the codes have a name");
      return;
    }
    if (classes.includes("itsyncs-file") || classes.includes("itsyncs-path")) return;
    for (const child of node.children) {
      if (typeof child === "string") drawn.push(child);
      else visit(child);
    }
  };
  const panel = panelView(panelModel(facts, events));
  visit(panel);
  visit(activityView(activityModel(events, FAKE_CLOCK)));
  assert.ok(details > 10, "the details are there");
  const text = drawn.join(" ");
  for (const code of codes) assert.ok(!text.includes(code), `"${code}" is drawn in the panel`);
  // A notice has no details to open, so it never holds a code.
  for (const event of events) {
    const notice = noticeModel(event);
    for (const code of codes) {
      assert.ok(!`${notice?.title} ${notice?.text}`.includes(code), `"${code}" is in a notice`);
    }
  }
});

test("the table of codes in the spec is what the code says", () => {
  const built = table(allRows());
  const before = existsSync(SPEC) ? readFileSync(SPEC, "utf8") : `${START}\n${END}\n`;
  const from = before.indexOf(START);
  const to = before.indexOf(END);
  assert.ok(from >= 0 && to > from, "the spec has the two marks of the table");
  const now = before.slice(from + START.length, to).trim();
  if (process.env.ITSYNCS_WRITE_WORDS === "1") {
    writeFileSync(SPEC, `${before.slice(0, from + START.length)}\n\n${built}\n${before.slice(to)}`);
    return;
  }
  assert.equal(
    now,
    built.trim(),
    "specs/006-words/codes.md differs from the texts: build, then run this test once with ITSYNCS_WRITE_WORDS=1",
  );
});

// Agreement with the other packages, read as text

test("the reasons a name is not accepted are those of the path rules", () => {
  const source = readSource("sync-rules/src/paths.ts");
  const union = /export type PathRefusal =([^;]*);/.exec(source)?.[1] ?? "";
  const reasons = [...union.matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);
  assert.ok(reasons.length > 0);
  assert.deepEqual(Object.keys(REJECTED_WHY).sort(), [...reasons].sort());
  // The numbers in the sentences are the rules' own.
  assert.match(source, /MAX_PATH_UNITS = 1024;/);
  assert.match(source, /MAX_NAME_BYTES = 255;/);
  assert.match(REJECTED_WHY["path-too-long"] ?? "", /1,024/);
  assert.match(REJECTED_WHY["name-too-long"] ?? "", /255/);
  // A reason of a later version adds nothing, and the sentence still ends.
  assert.equal(ITEM.rejected(FILE, "later-reason").what, ITEM.rejected(FILE).what);
  assert.match(ITEM.rejected(FILE).what, /folder\.$/);
});

test("the plugin's own activity codes and the reasons to wait are those of their sources", () => {
  const ports = readSource("plugin-host/src/ports.ts");
  const union = /export type WithheldReason =([^;]*);/.exec(ports)?.[1] ?? "";
  const withheld = [...union.matchAll(/"([a-z-]+)"/g)].map((m) => `file-${m[1]}`);
  assert.ok(withheld.length > 0);
  assert.deepEqual([...HOST_MESSAGE_CODES].sort(), [...withheld, "file-recovered"].sort());
  const app = readSource("plugin/src/plugin-app.ts");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the plugin's source is read as text
  assert.ok(app.includes("code: `file-${reason}`"), "the plugin names them so");
  assert.ok(app.includes('code: "file-recovered"'));
  const pipeline = readSource("server-core/src/operation-pipeline.ts");
  const block = /RETRY_REASONS = \{([^}]*)\}/.exec(pipeline)?.[1] ?? "";
  const reasons = [...block.matchAll(/: "([a-z-]+)"/g)].map((m) => m[1] as string);
  assert.ok(reasons.length > 0);
  assert.deepEqual(Object.keys(RETRY_TEXT).sort(), [...reasons].sort());
});

// The word list

/** Words the list rules out (specs/006-words/words.md), in any text of any screen. */
const RULED_OUT: readonly (readonly [RegExp, string])[] = [
  [/\bsecond cop(y|ies)\b/i, "conflict copy"],
  [/\b(needs?|need) you\b/i, "needs attention"],
  [/\b(files? with )?two versions kept\b|\bfiles with two versions\b/i, "conflict"],
  [/\bserver(’s|'s)? (web )?page\b/i, "admin page"],
  [/\bserver's (vault )?folder\b/i, "server folder"],
  [/\bpair(s|ed|ing)?\b/i, "connect"],
  [/\b(token|protocol|API|queue|payload|operation|sync engine|recycle bin)\b/i, "a plain word"],
  [/\b(error|fatal|invalid|unable to)\b/i, "a calm word"],
  [/\bby its own\b|\bstays for a day\b|\bdid not take\b|\bcan't take\b/i, "plain English"],
  [/\b(item|file|change|folder|cop(y|ie))\(s\)/i, "one sentence for one, one for many"],
];

/** The text of a tree: what is drawn and what is read, but for codes and the user's own names. */
function wordsOf(tree: VElement): string {
  const words: string[] = [];
  const visit = (node: VElement): void => {
    const classes = String(node.attrs.class ?? "").split(" ");
    if (classes.includes("itsyncs-details") || classes.includes("itsyncs-path")) return;
    if (classes.includes("itsyncs-file") || classes.includes("itsyncs-kv")) return;
    for (const name of ["aria-label", "title"]) {
      if (typeof node.attrs[name] === "string") words.push(node.attrs[name]);
    }
    for (const child of node.children) {
      if (typeof child === "string") words.push(child);
      else visit(child);
    }
  };
  visit(tree);
  return words.join(" ").replace(/"[^"]*"/g, '""');
}

test("no screen of the plugin uses a word the word list rules out", () => {
  const texts = [
    ...deviceScenes()
      // The tones and the parts are shown with words of their own, which no person sees.
      .filter((scene) => !/^(Parts|Badge|Tone)/.test(scene.component))
      .map((scene) => [`${scene.component}: ${scene.state}`, wordsOf(scene.tree)] as const),
    ...allRows().map(
      (row) =>
        [
          `${row.group}: ${row.code}`,
          `${row.title} ${row.text} ${row.next}`.replace(/"[^"]*"/g, '""'),
        ] as const,
    ),
  ];
  assert.ok(texts.length > 200);
  for (const [name, text] of texts) {
    for (const [pattern, instead] of RULED_OUT) {
      const found = pattern.exec(text)?.[0];
      assert.equal(found, undefined, `${name} says "${found}": the word is "${instead}"`);
    }
  }
});

test("one count, one sentence: 1 item, 2 items", () => {
  const needs = (n: number): string =>
    statusModel(
      fakeFacts({
        status: fakeStatus("error", { nextStep: "review-held-items", heldCount: n }),
      }),
    ).label;
  assert.equal(needs(1), "1 item needs attention");
  assert.equal(needs(2), "2 items need attention");
  assert.equal(needs(1200), "1,200 items need attention");
  const done = (secondCopies: number) => pairingModel({ ...FAKE_PAIRING, step: 5, secondCopies });
  assert.deepEqual(done(1).lead, ["1 file had a conflict. Both versions were kept."]);
  assert.equal(done(1).buttons[1]?.label, "Review 1 conflict");
  assert.equal(done(3).buttons[1]?.label, "Review 3 conflicts");
  assert.equal(ITEM.heldMany(1).label, "1 old copy kept on this device");
  assert.equal(ITEM.heldMany(12).label, "12 old copies kept on this device");
});

// Waiting, empty and failed

test("a wait has words: connecting, the history, the list of conflicts", () => {
  for (const step of [1, 2] as const) {
    const vm = pairingModel({ ...FAKE_PAIRING, step, busy: true });
    assert.equal(vm.lead.at(-1), PAIRING_BUSY);
    assert.equal(vm.buttons[0]?.off, PAIRING_BUSY, "the server is not asked twice");
    assert.equal(vm.buttons[1]?.off, null, "the way back stays");
    assert.equal(pairingModel({ ...FAKE_PAIRING, step }).buttons[0]?.off, null);
  }
  const wait = historyWaitView(FILE);
  assert.deepEqual(auditTree(wait), []);
  assert.match(spokenText(wait), /plan\.md .*Loading the history…$/);
  const failed = historyFailedView(FILE, HISTORY.offline);
  assert.deepEqual(auditTree(failed), []);
  assert.match(textOf(failed), /Try again when this device is online. Try again$/);
  const asking = conflictListView({ pairs: [], fromServer: true, loading: true });
  assert.deepEqual(auditTree(asking), []);
  assert.match(textOf(asking), /Looking for conflicts…$/);
  assert.doesNotMatch(textOf(asking), /No conflicts/, "nothing is claimed before the answer");
  const none = textOf(conflictListView({ pairs: [], fromServer: true }));
  assert.match(none, /^Conflicts No conflicts\. When a file is changed in two places/);
});

// Dates as the person writes them

test("a date follows the person's own way of writing it, when the host says which", () => {
  const at = Date.UTC(2026, 2, 5, 13, 2);
  const clock = (locale?: string): Clock => ({
    nowMs: Date.UTC(2026, 10, 29, 12, 0),
    offsetMinutes: 60,
    ...(locale === undefined ? {} : { locale }),
  });
  assert.equal(exactTime(at, clock()), "5 Mar 2026, 14:02");
  assert.equal(dayText(at, clock()), "5 Mar 2026");
  assert.match(exactTime(at, clock("en-US")), /^Mar 5, 2026, 2:02\sPM$/);
  assert.match(exactTime(at, clock("de")), /^05\.03\.2026, 14:02$/);
  assert.equal(dayText(at, clock("en-GB")), "5 Mar 2026");
  assert.match(dayText(at, clock("de")), /^05\.03\.2026$/);
  // A tag the runtime does not know, or none, gives the form that can't be misread.
  assert.equal(exactTime(at, clock("not a locale")), "5 Mar 2026, 14:02");
  assert.equal(exactTime(at, clock("")), "5 Mar 2026, 14:02");
  assert.equal(dayText(clock().nowMs, clock("de")), "Today");
});
