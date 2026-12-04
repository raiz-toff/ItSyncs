/**
 * The setup code page of the first run, and "Add a device".
 *
 * Answers (constitution X): What do I do? What went wrong?
 *
 * Both belong to specs that are not written yet, so every fact is the host's. The page never holds
 * the setup code the server expects, and a pairing code is shown only while the host says it works.
 */
import {
  actionsView,
  type ButtonVm,
  button,
  type FieldVm,
  fieldView,
  groupCode,
  h,
  icon,
  moreView,
  type ProgressVm,
  plural,
  problemView,
  progressView,
  type VElement,
} from "@obsidockd/ui";

// Setup code

export const SETUP_PROBLEMS = ["wrong", "expired", "too-many-tries", "already-used"] as const;
export type SetupProblem = (typeof SETUP_PROBLEMS)[number];

/** How the server was started: in the Docker image, by the try, or directly. */
export type SetupWhere = "docker" | "try" | "direct";

export interface SetupFacts {
  readonly appName: string;
  /** The command that prints the code. */
  readonly command: string;
  /** Left out: a server that does not say, which is taken as one in Docker. */
  readonly where?: SetupWhere;
  readonly typed: string;
  readonly problem: SetupProblem | null;
}

export interface SetupVm {
  readonly title: string;
  readonly lead: readonly string[];
  readonly command: string;
  readonly field: FieldVm | null;
  readonly problem: string | null;
  readonly buttons: readonly ButtonVm[];
  readonly footer: string;
}

/** Where the server printed the setup code, and how it prints a new one. */
const SETUP_WHERE: Readonly<
  Record<SetupWhere, { readonly printed: string; readonly expired: string }>
> = {
  docker: {
    printed:
      "The server printed a setup code in the container's log when it started. The code works for 30 minutes.",
    expired:
      "This code has expired. Nothing was changed. Restart the container, and the server prints a new code.",
  },
  try: {
    printed:
      "The server printed a setup code in its window when it started. The code works for 30 minutes.",
    expired:
      "This code has expired. Nothing was changed. Stop the server and start it again, and it prints a new code.",
  },
  direct: {
    printed:
      "The server printed a setup code in its log when it started. The code works for 30 minutes.",
    expired:
      "This code has expired. Nothing was changed. Restart the server, and it prints a new code.",
  },
};

const SETUP_TEXT: Readonly<Record<Exclude<SetupProblem, "expired">, string>> = {
  wrong: "That code does not match. Nothing was changed. Check it and type it again.",
  "too-many-tries":
    "There were too many tries. Nothing was changed. Wait some minutes, then type the code again.",
  "already-used":
    "This server already has an admin, so the setup code no longer works. Nothing was changed. Sign in.",
};

export function setupModel(facts: SetupFacts): SetupVm {
  const used = facts.problem === "already-used";
  const where = SETUP_WHERE[facts.where ?? "docker"];
  const problem =
    facts.problem === null
      ? null
      : facts.problem === "expired"
        ? where.expired
        : SETUP_TEXT[facts.problem];
  return {
    title: `Set up ${facts.appName}`,
    lead: [where.printed, "To see it again, run this command on the server:"],
    command: facts.command,
    field: used
      ? null
      : {
          id: "setup-code",
          name: "setupCode",
          label: "Setup code",
          value: facts.typed,
          help: "With or without spaces, in capital letters or not.",
          problem,
          required: true,
          kind: "code",
        },
    problem: used ? problem : null,
    buttons: [
      used
        ? button("Sign in", { kind: "sign-in" }, "main")
        : button("Continue", { kind: "setup-continue" }, "main"),
      button("Copy the command", { kind: "copy-command" }, "link"),
    ],
    footer: `${facts.appName} is not affiliated with Obsidian.`,
  };
}

export function setupView(vm: SetupVm): VElement {
  return h(
    "form",
    { class: "itsyncs-first-run", "aria-labelledby": "setup-title", novalidate: true },
    h("h1", { id: "setup-title", class: "itsyncs-page-title" }, vm.title),
    vm.lead.map((line) => h("p", { class: "itsyncs-reason" }, line)),
    h("pre", { class: "itsyncs-code" }, vm.command),
    vm.field === null ? null : fieldView(vm.field),
    vm.problem === null ? null : problemView(vm.problem),
    actionsView(vm.buttons),
    h("p", { class: "itsyncs-help" }, vm.footer),
  );
}

// Add a device

export type AddDeviceStep = "start" | "code" | "expired" | "connected" | "no-vault";

export interface AddDeviceFacts {
  readonly appName: string;
  readonly step: AddDeviceStep;
  readonly vaults: readonly { readonly id: string; readonly name: string }[];
  readonly chosenVault: string | null;
  /** Only while the code works. */
  readonly code: string | null;
  readonly link: string | null;
  /** The QR code as rows of dark and light, from the host. Null when it has none. */
  readonly qr: readonly (readonly boolean[])[] | null;
  readonly worksForMinutes: number | null;
  readonly deviceName: string | null;
  readonly progress: { readonly done: number; readonly total: number } | null;
}

export interface AddDeviceVm {
  readonly title: string;
  readonly lead: readonly string[];
  readonly vaults: readonly {
    readonly id: string;
    readonly name: string;
    readonly chosen: boolean;
  }[];
  readonly code: string | null;
  readonly link: string | null;
  readonly qr: readonly (readonly boolean[])[] | null;
  readonly waiting: string | null;
  readonly progress: ProgressVm | null;
  readonly buttons: readonly ButtonVm[];
}

export function addDeviceModel(facts: AddDeviceFacts): AddDeviceVm {
  const base: AddDeviceVm = {
    title: "Add a device",
    lead: [],
    vaults: [],
    code: null,
    link: null,
    qr: null,
    waiting: null,
    progress: null,
    buttons: [],
  };
  switch (facts.step) {
    case "no-vault":
      return {
        ...base,
        lead: ["There is no vault yet, so no device can be connected. Nothing was changed."],
        buttons: [button("Show vaults", { kind: "add-vault" }, "main")],
      };
    case "start":
      return {
        ...base,
        lead: [
          `Install the ${facts.appName} plugin in Obsidian on that device first. The first sync deletes nothing.`,
        ],
        vaults:
          facts.vaults.length > 1
            ? facts.vaults.map((v) => ({ ...v, chosen: v.id === facts.chosenVault }))
            : [],
        buttons: [button("Show code", { kind: "show-code" }, "main")],
      };
    case "code":
      return {
        ...base,
        lead: [
          "Scan this with the device, or type the code in the plugin.",
          facts.worksForMinutes === null
            ? "It works for one device."
            : plural(
                facts.worksForMinutes,
                "It works for {n} minute and for one device.",
                "It works for {n} minutes and for one device.",
              ),
        ],
        code: facts.code === null ? null : groupCode(facts.code),
        link: facts.link,
        qr: facts.qr,
        waiting: "Waiting for the device to connect…",
        buttons: [
          button("Copy link", { kind: "copy-link" }),
          button("Make a new code", { kind: "new-code" }),
        ],
      };
    case "expired":
      return {
        ...base,
        lead: ["This code has expired. Nothing was connected. Make a new one."],
        buttons: [button("Make a new code", { kind: "new-code" }, "main")],
      };
    case "connected": {
      const name = facts.deviceName ?? "The device";
      return {
        ...base,
        lead: [
          facts.progress === null
            ? `${name} is connected. Its first sync starts when Obsidian is open on it, and deletes nothing.`
            : `${name} is connected. The first sync deletes nothing.`,
        ],
        progress:
          facts.progress === null
            ? null
            : {
                words: plural(
                  facts.progress.total,
                  `First sync: ${facts.progress.done} of {n} file`,
                  `First sync: ${facts.progress.done} of {n} files`,
                ),
                percent:
                  facts.progress.total === 0
                    ? null
                    : (facts.progress.done / facts.progress.total) * 100,
              },
        buttons: [
          button("Done", { kind: "pairing-done" }, "main"),
          button("Add another device", { kind: "add-device" }),
        ],
      };
    }
    default:
      return facts.step satisfies never;
  }
}

/** A QR code as one picture: dark squares on white, in both themes, so that a camera can read it. */
function qrView(rows: readonly (readonly boolean[])[]): VElement {
  const size = rows.length + 8; // four light squares on each side
  const squares = rows
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : "")))
    .join("");
  return h(
    "svg",
    {
      class: "itsyncs-qr",
      viewBox: `0 0 ${size} ${size}`,
      role: "img",
      "aria-label": "QR code with the link to connect a device. The code below does the same.",
    },
    h("path", { d: squares }),
  );
}

export function addDeviceView(vm: AddDeviceVm): VElement {
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "add-device-title" },
    h("h1", { id: "add-device-title", class: "itsyncs-page-title" }, vm.title),
    vm.lead.map((line) => h("p", { class: "itsyncs-reason" }, line)),
    vm.vaults.length === 0
      ? null
      : h(
          "fieldset",
          { class: "itsyncs-fieldset" },
          h("legend", {}, "Vault"),
          vm.vaults.map((v) =>
            h(
              "div",
              { class: "itsyncs-check-row" },
              h("input", {
                id: `vault-${v.id}`,
                type: "radio",
                name: "vault",
                value: v.id,
                checked: v.chosen,
                class: "itsyncs-check",
              }),
              h("label", { for: `vault-${v.id}` }, v.name),
            ),
          ),
        ),
    vm.code === null && vm.qr === null
      ? null
      : h(
          "div",
          { class: "itsyncs-panel itsyncs-pair" },
          vm.qr === null ? null : qrView(vm.qr),
          h(
            "div",
            { class: "itsyncs-body" },
            vm.code === null
              ? null
              : [
                  h("p", { class: "itsyncs-help" }, "Code"),
                  h("p", { class: "itsyncs-pair-code" }, vm.code),
                  vm.waiting === null
                    ? null
                    : h(
                        "p",
                        { class: "itsyncs-waiting", role: "status" },
                        icon("refresh-cw", "itsyncs-tone-busy itsyncs-spin"),
                        vm.waiting,
                      ),
                ],
            vm.link === null
              ? null
              : moreView("Show the link", h("p", { class: "itsyncs-path" }, vm.link)),
          ),
        ),
    vm.waiting === null || vm.code !== null
      ? null
      : h("p", { class: "itsyncs-text", role: "status" }, vm.waiting),
    vm.progress === null ? null : progressView(vm.progress),
    actionsView(vm.buttons),
  );
}
