/**
 * The Vaults page.
 *
 * Answers (constitution X): Is my data safe?
 */
import {
  actionsView,
  type BadgeVm,
  type ButtonVm,
  badgeView,
  button,
  bytes,
  type EmptyVm,
  emptyView,
  h,
  icon,
  moreView,
  type ProgressVm,
  plural,
  progressView,
  relative,
  type StateText,
  stateTextView,
  type VElement,
} from "@obsidockd/ui";
import type { ServerFacts, VaultFacts } from "./facts.js";
import { menuView } from "./menu.js";
import { BANNER } from "./text.js";

export interface VaultVm extends StateText {
  readonly id: string;
  readonly name: string;
  readonly badge: BadgeVm;
  /** The one short reason. */
  readonly line: string;
  /** What it holds, in a few words. */
  readonly summary: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly space: ProgressVm | null;
  readonly buttons: readonly ButtonVm[];
}

export interface VaultsVm {
  readonly vaults: readonly VaultVm[];
  readonly empty: EmptyVm | null;
  readonly note: string | null;
  readonly add: ButtonVm;
}

type VaultState = "closed" | "full" | "paused" | "starting" | "open";

function stateOf(vault: VaultFacts, facts: ServerFacts): VaultState {
  if (facts.phase === "starting") return "starting";
  if (facts.phase === "held") return "paused";
  if (vault.closed) return "closed";
  const { bytesUsed, bytesLimit } = vault;
  return bytesUsed !== null && bytesLimit !== null && bytesUsed >= bytesLimit ? "full" : "open";
}

const BADGE: Readonly<Record<VaultState, BadgeVm>> = {
  closed: { tone: "attention", icon: "circle-pause", word: "Paused" },
  full: { tone: "attention", icon: "triangle-alert", word: "Full" },
  paused: { tone: "attention", icon: "circle-pause", word: "Paused" },
  starting: { tone: "quiet", icon: "refresh-cw", word: "Starting" },
  open: { tone: "good", icon: "circle-check", word: "Ready" },
};

const LINE: Readonly<Record<VaultState, string>> = {
  closed: "Nothing is lost. The server keeps trying.",
  full: "Devices keep what they have not sent.",
  paused: "The server takes no changes while sync is paused.",
  starting: "The server is checking its data.",
  open: "Each change it confirms is in the history.",
};

function summaryOf(vault: VaultFacts): string {
  const { files, bytesUsed, bytesLimit } = vault;
  const parts = [
    ...(files === null ? [] : [plural(files, "{n} file", "{n} files")]),
    ...(bytesUsed === null
      ? []
      : [
          bytesLimit === null
            ? `${bytes(bytesUsed)} used`
            : `${bytes(bytesUsed)} of ${bytes(bytesLimit)} used`,
        ]),
  ];
  return parts.length === 0 ? "Its size is not known." : parts.join(", ");
}

function textOf(state: VaultState, vault: VaultFacts): StateText {
  switch (state) {
    case "closed":
      return BANNER.vaultClosed(vault.name);
    case "full":
      return {
        what: `Vault "${vault.name}" is at its storage limit.`,
        safe: "Devices keep the changes they have not sent. No history was removed.",
        todo: "Free space or raise the limit.",
      };
    case "paused":
      return {
        what: "Sync is paused for every vault.",
        safe: "The server takes no changes while sync is paused.",
        todo: "The message at the top says what to do.",
      };
    case "starting":
      return {
        what: "The server is checking this vault's data.",
        safe: "The server takes no changes until that has ended.",
        todo: "Nothing to do.",
      };
    case "open":
      return {
        what: "This vault syncs normally.",
        safe: "Each change it confirms is in the history.",
        todo: "Nothing to do.",
      };
    default:
      return state satisfies never;
  }
}

function vaultVm(vault: VaultFacts, facts: ServerFacts): VaultVm {
  const state = stateOf(vault, facts);
  const known = (n: number | null, text: (n: number) => string): string =>
    n === null ? "Not known" : text(n);
  const { bytesUsed, bytesLimit } = vault;
  return {
    ...textOf(state, vault),
    id: vault.id,
    name: vault.name,
    badge: BADGE[state],
    line: LINE[state],
    summary: summaryOf(vault),
    rows: [
      ["Files", known(vault.files, (n) => plural(n, "{n}", "{n}"))],
      ["Last change", known(vault.lastChangeAt, (ms) => relative(ms, facts.clock).shown)],
      ["History kept", known(vault.historyDays, (n) => plural(n, "{n} day", "{n} days"))],
      [
        "Devices",
        vault.devicesBehind === 0
          ? plural(vault.devices, "{n}", "{n}")
          : `${plural(vault.devices, "{n}", "{n}")}, ${plural(vault.devicesBehind, "{n} behind", "{n} behind")}`,
      ],
      ["Deletes waiting for you", plural(vault.deletesWaiting, "{n}", "{n}")],
    ],
    space:
      bytesUsed === null
        ? null
        : {
            words:
              bytesLimit === null
                ? `${bytes(bytesUsed)} used`
                : `${bytes(bytesUsed)} of ${bytes(bytesLimit)} used`,
            percent:
              bytesLimit === null || bytesLimit === 0
                ? null
                : Math.min(100, (bytesUsed / bytesLimit) * 100),
          },
    buttons: [
      button(`Open history of "${vault.name}"`, { kind: "go-history", target: vault.id }),
      button(`Export "${vault.name}"`, { kind: "export-vault", target: vault.id }),
    ],
  };
}

export function vaultsModel(facts: ServerFacts): VaultsVm {
  return {
    vaults: facts.vaults.map((v) => vaultVm(v, facts)),
    empty:
      facts.vaults.length === 0
        ? {
            text: "No vaults. A vault is one set of notes. Add one on the server, then connect a device to it.",
            button: null,
          }
        : null,
    // Constitution VIII: the pages say plainly what an admin can read.
    note: facts.severalUsers ? "An admin of this server can read the notes of every vault." : null,
    add: button("How to add a vault", { kind: "add-vault" }),
  };
}

export function vaultsView(vm: VaultsVm): VElement {
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "vaults-title" },
    h(
      "div",
      { class: "itsyncs-page-head" },
      h("h1", { id: "vaults-title", class: "itsyncs-page-title" }, "Vaults"),
      actionsView([vm.add]),
    ),
    vm.note === null ? null : h("p", { class: "itsyncs-text" }, vm.note),
    vm.empty === null ? null : emptyView(vm.empty),
    vm.vaults.length === 0
      ? null
      : h(
          "ul",
          { class: "itsyncs-list" },
          vm.vaults.map((v, i) =>
            h(
              "li",
              { class: "itsyncs-panel", "data-key": v.id },
              h(
                "div",
                { class: "itsyncs-panel-head" },
                icon("folder"),
                h("h2", { class: "itsyncs-panel-title" }, v.name),
                badgeView(v.badge),
                menuView(`vault-menu-${i}`, `Actions for ${v.name}`, v.buttons),
              ),
              v.badge.tone === "good" ? null : h("p", { class: "itsyncs-reason" }, v.line),
              v.space === null ? null : progressView(v.space),
              h(
                "dl",
                { class: "itsyncs-figures" },
                v.rows.map(([name, value]) => h("div", {}, h("dt", {}, name), h("dd", {}, value))),
              ),
              moreView("What this means", stateTextView(v)),
            ),
          ),
        ),
  );
}
