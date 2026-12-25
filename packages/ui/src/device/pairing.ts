/**
 * The pairing screen of the device, called "Connect" in the interface, and the connection test.
 *
 * Answers (constitution X): Is my data safe? What went wrong, and what do I do?
 *
 * Pairing has no spec yet (`device-pairing-and-auth`), so every fact here is the host's. Nothing is
 * sent to the server before "Connect this device", and the first sync deletes nothing
 * (constitution III).
 */
import { plural } from "../format.js";
import { icon } from "../icons.js";
import {
  actionsView,
  type ButtonVm,
  button,
  type DetailsVm,
  type FieldVm,
  type ProgressVm,
  rowView,
} from "../parts.js";
import { h, type VElement } from "../tree.js";
import { BUTTON, HEADLINE } from "./text.js";

export const PAIRING_PROBLEMS = [
  "code-expired",
  "code-wrong",
  "code-used",
  "too-many-tries",
  "no-network",
  "not-found",
  "not-our-server",
  "certificate",
  "not-secure",
  "version",
  "server-paused",
  "setup-first",
  "rate-limited",
  "unknown",
] as const;
export type PairingProblem = (typeof PAIRING_PROBLEMS)[number];

export type OtherSync = {
  readonly tool: string;
  /** `sure` stops the first sync. `maybe` warns and asks. */
  readonly certainty: "sure" | "maybe";
  readonly understood: boolean;
};

export interface PairingFacts {
  readonly appName: string;
  readonly step: 1 | 2 | 3 | 4 | 5;
  /** True after a stop: the person connects a device the server knew. */
  readonly again: boolean;
  readonly address: string;
  readonly code: string;
  readonly deviceName: string;
  readonly serverName: string | null;
  readonly vaultName: string | null;
  readonly alreadyConnectedTo: string | null;
  readonly problem: PairingProblem | null;
  /** A code for support, under "Details". */
  readonly problemCode: string | null;
  readonly localFiles: number | null;
  readonly serverFiles: number | null;
  readonly otherSync: OtherSync | null;
  readonly progress: { readonly done: number | null; readonly total: number | null } | null;
  /** Second copies the first sync made. Null when it is not known. */
  readonly secondCopies: number | null;
  /** True while the server is asked and has not answered. Absent: false. */
  readonly busy?: boolean;
  /** True when this host offers an in-app QR code camera/image scanner. */
  readonly canScanQr?: boolean;
  /** A calm message from the QR scanner when nothing was scanned or the code was unrelated. */
  readonly scanNotice?: string | null;
}

export interface PairingVm {
  readonly step: number;
  readonly title: string;
  readonly lead: readonly string[];
  /** What the first sync does and does not, in full. */
  readonly more: readonly string[];
  readonly rows: readonly (readonly [string, string])[];
  readonly facts: readonly string[];
  readonly fields: readonly FieldVm[];
  readonly problem: string | null;
  readonly details: DetailsVm | null;
  readonly understand: { readonly checked: boolean } | null;
  readonly progress: ProgressVm | null;
  readonly buttons: readonly ButtonVm[];
}

/** The steps a person goes through. The first sync and its end need nothing from them. */
export const PAIRING_STEPS = 3;

function problemText(facts: PairingFacts): string | null {
  const { problem, appName } = facts;
  const kept = "Nothing on this device was changed.";
  switch (problem) {
    case null:
      return null;
    case "code-expired":
      return `This code has expired. ${kept} Make a new code on the admin page.`;
    case "code-wrong":
      return `That code does not match, or it has expired. ${kept} Check it and type it again, or make a new code on the admin page.`;
    case "code-used":
      return `This code was already used. ${kept} Make a new code on the admin page.`;
    case "too-many-tries":
      return `There were too many tries, so this code no longer works. ${kept} Make a new code on the admin page.`;
    case "no-network":
      return `This device has no network connection. ${kept} Connect it to a network and try again.`;
    case "not-found":
      return `No server answers at "${facts.address}". ${kept} Check the address, and that the server is running.`;
    case "not-our-server":
      return `Something answers at this address, but it is not ${appName}. ${kept} Check the address.`;
    case "certificate":
      return `A secure connection to the server could not be made. ${kept} Ask the server's owner to check its HTTPS setup.`;
    case "not-secure":
      return `This address starts with "http", which is not secure. ${kept} Use the address that starts with "https".`;
    case "version":
      return `This plugin and the server use versions that do not work together. ${kept} Update the plugin, or ask the owner to update the server.`;
    case "server-paused":
      return `The server has paused sync for now. ${kept} Try again later.`;
    case "setup-first":
      return `The server is not set up yet. ${kept} Open the server's address in a browser, choose a password there, and try again.`;
    case "rate-limited":
      return `The server got too many requests from here in a short time. ${kept} Wait a minute and try again. The code is still good.`;
    case "unknown":
      return `Connecting did not work, for a reason this version of the plugin does not know. ${kept} Copy the details and report the problem.`;
    default:
      return problem satisfies never;
  }
}

/** The field a problem is about. */
function problemField(problem: PairingProblem | null): "address" | "code" | null {
  switch (problem) {
    case "code-expired":
    case "code-wrong":
    case "code-used":
    case "too-many-tries":
      return "code";
    case "not-found":
    case "not-our-server":
    case "not-secure":
      return "address";
    default:
      return null;
  }
}

function step1(facts: PairingFacts): PairingVm {
  const text = problemText(facts);
  const at = problemField(facts.problem);
  const base = blank(facts, 1);
  if (facts.alreadyConnectedTo !== null && !facts.again) {
    return {
      ...base,
      title: "Connect to a server",
      lead: [
        `This vault is already connected to "${facts.alreadyConnectedTo}".`,
        "Nothing changes unless you continue. Your files stay on this device.",
      ],
      buttons: [
        button("Cancel", { kind: "pair-cancel" }, "main"),
        button("Connect to another server", { kind: "connect" }),
      ],
    };
  }
  return {
    ...base,
    title: facts.again ? "Connect again" : "Connect to a server",
    lead: facts.again
      ? [
          "Your files and unsent changes are kept. Every file is then compared with the server, and nothing is deleted.",
        ]
      : [
          "On the admin page of your server, choose Add a device. Scan the QR code, or type the address and the code shown there.",
        ],
    fields: [
      {
        id: "pair-address",
        name: "address",
        label: "Server address",
        value: facts.address,
        help: "You can also paste the whole connect link here.",
        problem: at === "address" ? text : null,
        required: true,
        kind: "url",
      },
      {
        id: "pair-code",
        name: "code",
        label: "Code",
        value: facts.code,
        help: null,
        problem: at === "code" ? text : null,
        required: true,
        kind: "code",
      },
    ],
    problem: at === null ? (text ?? facts.scanNotice ?? null) : null,
    buttons: [
      button(facts.problem === null ? "Continue" : "Try again", { kind: "pair-next" }, "main"),
      button("Cancel", { kind: "pair-cancel" }),
      ...(facts.canScanQr === true ? [button("Scan QR code", { kind: "pair-scan" }, "link")] : []),
    ],
  };
}

function step2(facts: PairingFacts): PairingVm {
  const rows: (readonly [string, string])[] = [["Address", facts.address]];
  if (facts.serverName !== null) rows.push(["Server", facts.serverName]);
  if (facts.vaultName !== null) rows.push(["Vault", facts.vaultName]);
  const blocked = facts.problem === "version";
  return {
    ...blank(facts, 2),
    title: "Is this your server?",
    lead: ["Nothing has been sent yet."],
    rows,
    fields: [
      {
        id: "pair-name",
        name: "deviceName",
        label: "Name of this device",
        value: facts.deviceName,
        help: null,
        problem: null,
        required: true,
        kind: "text",
      },
    ],
    problem: problemText(facts),
    buttons: blocked
      ? [
          button(BUTTON.update, { kind: "update-plugin" }, "main"),
          button("Back", { kind: "pair-back" }),
        ]
      : [
          button(
            facts.problem === null ? "Connect this device" : "Try again",
            { kind: "pair-next" },
            "main",
          ),
          button("Back", { kind: "pair-back" }),
        ],
  };
}

function step3(facts: PairingFacts): PairingVm {
  const rows: (readonly [string, string])[] = [];
  if (facts.localFiles !== null) {
    rows.push(["This vault", plural(facts.localFiles, "{n} file", "{n} files")]);
  }
  if (facts.serverFiles !== null) {
    rows.push([
      facts.vaultName === null ? "On the server" : `"${facts.vaultName}" on the server`,
      plural(facts.serverFiles, "{n} file", "{n} files"),
    ]);
  }
  const other = facts.otherSync;
  const sure = other?.certainty === "sure";
  const waits = other !== null && !sure && !other.understood;
  const off = sure
    ? "Turn the other sync tool off first."
    : waits
      ? "Tick the box above first."
      : null;
  return {
    ...blank(facts, 3),
    title: "Before the first sync",
    lead: [],
    rows,
    facts: [
      "Nothing is deleted, here or on the server.",
      "If a file differs, both versions are kept.",
    ],
    more: [
      "A file that is the same in both places is left as it is.",
      "If this device has text that the server never had, both versions are kept.",
      "If this vault has notes you care about, make a backup copy first.",
    ],
    problem:
      other === null
        ? null
        : sure
          ? `${other.tool} is active in this vault. Two sync tools on one vault can undo each other's work. Nothing has been synced yet. Turn one off before you continue.`
          : `This vault looks like it is also synced by ${other.tool}. Two sync tools on one vault can undo each other's work. Nothing has been synced yet. Turn one off, or continue if you are sure.`,
    understand: other !== null && !sure ? { checked: other.understood } : null,
    buttons: [
      button("Start first sync", { kind: "pair-start" }, "main", off),
      button("Not now", { kind: "pair-cancel" }),
      button("Choose folders to skip on this device", { kind: "choose-folders" }, "link"),
    ],
  };
}

function step4(facts: PairingFacts): PairingVm {
  const done = facts.progress?.done ?? null;
  const total = facts.progress?.total ?? null;
  const words =
    done !== null && total !== null ? HEADLINE.filesOf(done, total) : HEADLINE.filesNotKnown;
  return {
    ...blank(facts, 4),
    title: "First sync",
    lead: [
      "The check deletes nothing. Keep using Obsidian, or close it: the check continues next time.",
    ],
    progress: {
      words,
      percent: done !== null && total !== null && total > 0 ? (done / total) * 100 : null,
    },
    buttons: [button("Continue in the background", { kind: "pair-done" }, "main")],
  };
}

function step5(facts: PairingFacts): PairingVm {
  const copies = facts.secondCopies;
  return {
    ...blank(facts, 5),
    title: "Connected",
    lead: [
      ...(copies === null || copies === 0
        ? ["The first sync has finished. It deleted nothing."]
        : []),
      ...(copies === null || copies === 0
        ? []
        : [
            plural(
              copies,
              "{n} file had a conflict. Both versions were kept.",
              "{n} files had a conflict. Both versions were kept.",
            ),
          ]),
    ],
    buttons: [
      button("Done", { kind: "pair-done" }, "main"),
      ...(copies === null || copies === 0
        ? []
        : [
            button(plural(copies, "Review {n} conflict", "Review {n} conflicts"), {
              kind: "open-panel",
            }),
          ]),
    ],
  };
}

function blank(facts: PairingFacts, step: number): PairingVm {
  return {
    step,
    title: "",
    lead: [],
    more: [],
    rows: [],
    facts: [],
    fields: [],
    problem: null,
    details:
      facts.problem === null || facts.problemCode === null
        ? null
        : {
            rows: [["Code", facts.problemCode]],
            copy: button(BUTTON.copyDetails, { kind: "copy-details" }, "link"),
          },
    understand: null,
    progress: null,
    buttons: [],
  };
}

/** While the server is asked, the button that asked says so, and can't ask twice. */
export const PAIRING_BUSY = "Asking the server…";

export function pairingModel(facts: PairingFacts): PairingVm {
  const vm = [step1, step2, step3, step4, step5][facts.step - 1]?.(facts) ?? step1(facts);
  if (facts.busy !== true) return vm;
  return {
    ...vm,
    lead: [...vm.lead, PAIRING_BUSY],
    buttons: vm.buttons.map((b) =>
      b.action.kind === "pair-next" ? { ...b, off: b.off ?? PAIRING_BUSY } : b,
    ),
  };
}

/** A code as it is shown: in groups of four. */
export function groupCode(code: string): string {
  const plain = code.replace(/[\s-]/g, "").toUpperCase();
  return plain.match(/.{1,4}/g)?.join(" ") ?? "";
}

export type TestResult = "not-tried" | "running" | "passed" | "failed";

export interface ConnectionTestFacts {
  readonly answers: TestResult;
  readonly secure: TestResult;
  readonly ourServer: TestResult;
  readonly versions: TestResult;
}

export interface ConnectionTestVm {
  readonly steps: readonly {
    readonly name: string;
    readonly result: TestResult;
    readonly todo: string | null;
  }[];
  readonly buttons: readonly ButtonVm[];
}

/** Four questions in order. One that was not asked says so, and is never shown as passed. */
export function connectionTestModel(facts: ConnectionTestFacts): ConnectionTestVm {
  const step = (name: string, result: TestResult, todo: string) => ({
    name,
    result,
    todo: result === "failed" ? todo : null,
  });
  return {
    steps: [
      step(
        "The server answers",
        facts.answers,
        "Check the address, this device's network, and that the server is running. Your files are not affected.",
      ),
      step(
        "The connection is secure",
        facts.secure,
        "Ask the server's owner to check its HTTPS setup. Your files are not affected.",
      ),
      step(
        "It is the right kind of server",
        facts.ourServer,
        "Something else answers at this address. Check the address. Your files are not affected.",
      ),
      step(
        "The versions work together",
        facts.versions,
        "Update the plugin, or ask the owner to update the server. Your files are not affected.",
      ),
    ],
    buttons: [button("Test again", { kind: "test-connection" }, "main")],
  };
}

const RESULT = {
  "not-tried": { word: "Not tried", icon: "circle-pause", tone: "quiet" },
  running: { word: "Checking", icon: "refresh-cw", tone: "busy" },
  passed: { word: "Works", icon: "circle-check", tone: "good" },
  failed: { word: "Does not work", icon: "triangle-alert", tone: "attention" },
} as const;

export function connectionTestView(vm: ConnectionTestVm): VElement {
  return h(
    "section",
    { class: "itsyncs-group", "aria-labelledby": "test-title" },
    h("h3", { id: "test-title", class: "itsyncs-group-title" }, "Connection test"),
    h(
      "ol",
      { class: "itsyncs-rows" },
      vm.steps.map((s) => {
        const r = RESULT[s.result];
        return rowView({
          key: s.name,
          icons: [icon(r.icon, `itsyncs-tone-${r.tone}`)],
          title: s.name,
          sub: s.todo,
          end: h("span", { class: "itsyncs-time" }, r.word),
          act: null,
          more: null,
        });
      }),
    ),
    actionsView(vm.buttons),
  );
}
