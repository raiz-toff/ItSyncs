/**
 * The decisions that wait for the owner: deletes the server paused, and changes found in the
 * server folder. There is no time limit, and nothing is decided by waiting (constitution IV).
 *
 * Answers (constitution X): Is my data safe? What do I do? Can I undo this?
 *
 * The core holds each file's delete on its own and takes one decision for each. A hold has no group
 * and no time, so the page groups the holds of one device in one vault and gives a time only when
 * the host knows one.
 */
import {
  type Action,
  actionsView,
  type BadgeVm,
  type ButtonVm,
  badgeView,
  button,
  buttonView,
  type ConfirmVm,
  count,
  type EmptyVm,
  emptyView,
  fileView,
  h,
  icon,
  listView,
  moreView,
  type ProgressVm,
  plural,
  progressView,
  relative,
  rowButtonView,
  rowView,
  stateTextView,
  type TimeText,
  timeView,
  type VElement,
  WINDOW_FROM,
  withAction,
} from "@obsidockd/ui";
import type { DeleteHoldFacts, DeleteHoldState, FindingFacts, ServerFacts } from "./facts.js";
import {
  DELETE,
  FINDING,
  FINDING_ENDED,
  FINDING_UNAVAILABLE,
  FINDING_UNAVAILABLE_OTHER,
  type TitledText,
} from "./text.js";

export interface DecisionFileVm {
  readonly holdId: string;
  readonly path: string;
  readonly chosen: boolean;
}

/** Files the owner ticked, and the actions for them. */
export interface SelectionVm {
  readonly all: ButtonVm;
  readonly words: string;
  readonly buttons: readonly ButtonVm[];
}

export interface DeleteGroupVm extends TitledText {
  readonly id: string;
  readonly state: DeleteHoldState;
  readonly badge: BadgeVm;
  readonly vault: string;
  readonly time: TimeText | null;
  readonly folders: readonly string[];
  /** Null when there is nothing to choose between: one file, or a decision already made. */
  readonly selection: SelectionVm | null;
  readonly files: readonly DecisionFileVm[];
  readonly progress: ProgressVm | null;
  readonly buttons: readonly ButtonVm[];
}

export interface FindingVm extends TitledText {
  readonly id: string;
  readonly state: FindingFacts["state"];
  readonly path: string;
  readonly badge: BadgeVm;
  readonly vault: string;
  readonly time: TimeText;
  readonly buttons: readonly ButtonVm[];
}

export interface DecisionsVm {
  readonly waiting: readonly DeleteGroupVm[];
  readonly decided: readonly DeleteGroupVm[];
  readonly emptyDeletes: EmptyVm | null;
  readonly heldFindings: readonly FindingVm[];
  readonly findings: readonly FindingVm[];
  readonly emptyFindings: EmptyVm | null;
  readonly useAll: ButtonVm | null;
}

const WAITING: BadgeVm = { tone: "attention", icon: "circle-pause", word: "Waiting for you" };

const DELETE_BADGE: Readonly<Record<DeleteHoldState, BadgeVm>> = {
  pending: WAITING,
  accepted: { tone: "quiet", icon: "trash-2", word: "Deleted" },
  "accepted-stale": { tone: "good", icon: "undo-2", word: "Kept" },
  restored: { tone: "good", icon: "undo-2", word: "Restored" },
};

/** Why nothing can be decided now, or null. The core refuses while it is held (SP-310). */
function offNow(facts: ServerFacts): string | null {
  return facts.phase === "serving" ? null : DELETE.held;
}

export function deleteGroupKey(hold: DeleteHoldFacts): string {
  return JSON.stringify([hold.state, hold.deviceId, hold.vaultName]);
}

function foldersOf(holds: readonly DeleteHoldFacts[]): string[] {
  const counts = new Map<string, number>();
  for (const { path } of holds) {
    if (path === null) continue;
    const at = path.lastIndexOf("/");
    const folder = at < 0 ? "the main folder of the vault" : path.slice(0, at);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts].map(([folder, n]) =>
    plural(n, `${folder} ({n} file)`, `${folder} ({n} files)`),
  );
}

function deleteText(state: DeleteHoldState, device: string, n: number): TitledText {
  return state === "pending" ? DELETE.pending(device, n) : DELETE[state](n);
}

function selectionOf(
  holds: readonly DeleteHoldFacts[],
  key: string,
  selected: readonly string[],
  off: string | null,
): SelectionVm {
  const n = holds.filter((hold) => selected.includes(hold.holdId)).length;
  return {
    all:
      n === holds.length
        ? button("Clear selection", { kind: "clear-selection", target: key }, "link")
        : button("Select all", { kind: "select-all-holds", target: key }, "link"),
    words: n === 0 ? "None selected" : plural(n, "{n} selected", "{n} selected"),
    buttons:
      n === 0
        ? []
        : [
            button(
              plural(n, "Restore {n} file", "Restore {n} files"),
              { kind: "restore-selected", target: key },
              "plain",
              off,
            ),
            button(
              plural(n, "Delete {n} file", "Delete {n} files"),
              { kind: "ask-accept-selected", target: key },
              "danger",
              off,
            ),
          ],
  };
}

/**
 * The owner actions for the chosen files of one group. The core takes one decision for each file, so
 * the host sends one action for each. A file that was decided in the meantime is left out.
 */
export function selectedActions(
  action: Action,
  selected: readonly string[],
  facts: Pick<ServerFacts, "holds">,
): readonly Action[] {
  const kind =
    action.kind === "restore-selected"
      ? "restore-hold"
      : action.kind === "accept-selected"
        ? "accept-hold"
        : null;
  if (kind === null) return [];
  return facts.holds
    .filter(
      (hold) =>
        hold.state === "pending" &&
        selected.includes(hold.holdId) &&
        deleteGroupKey(hold) === action.target,
    )
    .map((hold) => ({ kind, target: hold.holdId }));
}

function deleteGroup(
  holds: readonly DeleteHoldFacts[],
  facts: ServerFacts,
  selected: readonly string[],
): DeleteGroupVm {
  const first = holds[0] as DeleteHoldFacts;
  const key = deleteGroupKey(first);
  const device = first.deviceName ?? "A device";
  const n = holds.length;
  const pending = first.state === "pending";
  const work = pending ? (facts.holdWork[key] ?? null) : null;
  const off = work === null ? offNow(facts) : "A decision is being carried out.";
  const name = (hold: DeleteHoldFacts): string => hold.path ?? "a file whose name was not found";
  const known = holds.flatMap((hold) => (hold.askedAt === null ? [] : [hold.askedAt]));
  return {
    ...deleteText(first.state, device, n),
    id: key,
    state: first.state,
    badge: DELETE_BADGE[first.state],
    vault: first.vaultName,
    time: known.length === 0 ? null : relative(Math.max(...known), facts.clock),
    folders: foldersOf(holds),
    files: holds.map((hold) => ({
      holdId: hold.holdId,
      path: name(hold),
      chosen: selected.includes(hold.holdId),
    })),
    selection: pending && n > 1 ? selectionOf(holds, key, selected, off) : null,
    progress:
      work === null
        ? null
        : {
            words:
              work.decision === "accept"
                ? `Deleting ${work.done} of ${work.total}`
                : `Restoring ${work.done} of ${work.total}`,
            percent: work.total === 0 ? null : (work.done / work.total) * 100,
          },
    buttons: pending
      ? [
          button(
            plural(n, "Restore the file", "Restore the files"),
            { kind: "restore-hold", target: key },
            "main",
            off,
          ),
          button(
            plural(n, "Delete the file", "Delete the files"),
            { kind: "ask-accept-hold", target: key },
            "danger",
            off,
          ),
          button("Decide later", { kind: "decide-later", target: key }),
        ]
      : [],
  };
}

function deleteGroups(facts: ServerFacts, selected: readonly string[]): DeleteGroupVm[] {
  const groups = new Map<string, DeleteHoldFacts[]>();
  for (const hold of facts.holds) {
    const key = deleteGroupKey(hold);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [hold]);
    else group.push(hold);
  }
  return [...groups.values()].map((holds) => deleteGroup(holds, facts, selected));
}

const NO_USE = ["missing", "unreadable", "symlink", "canonical-collision"];

function findingVm(f: FindingFacts, facts: ServerFacts): FindingVm {
  const off = offNow(facts);
  const open = f.state === "held" || f.state === "flagged";
  const unusable = f.unavailableReason !== null || NO_USE.includes(f.category);
  const reason = f.unavailableReason ?? REASON_OF[f.category] ?? null;
  const ended = f.state === "applied" || f.state === "resolved" ? FINDING_ENDED[f.state] : null;
  const text = ended ?? FINDING[f.category](f.path);
  const buttons: ButtonVm[] = [];
  if (open) {
    buttons.push({
      ...button(
        "Use the server folder version",
        { kind: "use-disk-version", target: f.findingId },
        "plain",
        unusable ? (FINDING_UNAVAILABLE[reason ?? ""] ?? FINDING_UNAVAILABLE_OTHER) : off,
      ),
      short: "Use it",
    });
    if (f.category === "missing") {
      buttons.push(
        {
          ...button(
            "Restore from history",
            { kind: "restore-file", target: f.findingId },
            "main",
            off,
          ),
          short: "Restore",
        },
        button("Delete", { kind: "web-delete", target: f.findingId }, "danger", off),
      );
    }
  }
  return {
    ...text,
    id: f.findingId,
    state: f.state,
    path: f.path,
    badge:
      f.state === "held"
        ? WAITING
        : open
          ? { tone: "info", icon: "hard-drive", word: text.title }
          : { tone: "quiet", icon: "circle-check", word: text.title },
    vault: f.vaultName,
    time: relative(f.foundAt, facts.clock),
    buttons,
  };
}

/** The reason the core gives for a category it can never use. */
const REASON_OF: Readonly<Partial<Record<FindingFacts["category"], string>>> = {
  missing: "file-missing",
  unreadable: "file-unreadable",
  symlink: "symbolic-link",
  "canonical-collision": "canonical-collision",
};

/** `selected` are the holds the owner ticked. The page keeps them. */
export function decisionsModel(facts: ServerFacts, selected: readonly string[] = []): DecisionsVm {
  const groups = deleteGroups(facts, selected);
  const waiting = groups.filter((g) => g.state === "pending");
  const held = facts.findings.filter((f) => f.state === "held");
  const rest = facts.findings.filter((f) => f.state !== "held");
  return {
    waiting,
    decided: groups.filter((g) => g.state !== "pending"),
    emptyDeletes:
      waiting.length === 0
        ? {
            text: "No deletes are waiting. When the server pauses a delete, it shows up here so you can check it first.",
            button: null,
          }
        : null,
    heldFindings: held.map((f) => findingVm(f, facts)),
    findings: rest.map((f) => findingVm(f, facts)),
    emptyFindings:
      facts.findings.length === 0
        ? {
            text: "No difference between the server folder and the vault is listed.",
            button: null,
          }
        : null,
    useAll:
      held.length > 1
        ? button(
            plural(
              held.length,
              "Use {n} server folder version",
              "Use all {n} server folder versions",
            ),
            { kind: "ask-use-disk-version-all" },
            "plain",
            offNow(facts),
          )
        : null,
  };
}

export function acceptHoldModel(
  n: number,
  target: string,
  kind: "accept-hold" | "accept-selected" = "accept-hold",
): ConfirmVm {
  return {
    id: "accept-hold",
    title: plural(n, "Delete {n} file?", "Delete {n} files?"),
    body: [
      "Devices remove the files the next time they sync.",
      "The files go to Deleted files, and can be restored from there. A file that changed in the meantime is kept.",
    ],
    safe: button(plural(n, "Keep the file", "Keep the files"), { kind: "close" }, "main"),
    act: button(plural(n, "Delete the file", "Delete the files"), { kind, target }, "danger"),
  };
}

export function useAllModel(n: number): ConfirmVm {
  return {
    id: "use-all",
    title: plural(n, "Use {n} server folder version?", "Use all {n} server folder versions?"),
    body: [
      "Each version in the server folder is recorded as a new version, or as a conflict copy if the file changed in the meantime.",
      "The versions from before are in the history. A version that can't be used is left out and says why.",
    ],
    safe: button("Leave it as it is", { kind: "close" }, "main"),
    act: button("Use the server folder versions", { kind: "use-disk-version-all" }),
  };
}

const MORE = "What this means";

function fileRow(file: DecisionFileVm): VElement {
  return h(
    "li",
    { class: "itsyncs-item itsyncs-choose" },
    h(
      "label",
      { class: "itsyncs-item-line" },
      withAction(
        h("input", {
          type: "checkbox",
          class: "itsyncs-check",
          checked: file.chosen,
          "aria-label": `Choose ${file.path}`,
        }),
        { kind: "select-hold", target: file.holdId },
      ),
      fileView(file.path),
    ),
  );
}

function plainRow(file: DecisionFileVm): VElement {
  return h("li", { class: "itsyncs-path-row" }, fileView(file.path));
}

function filesView(vm: DeleteGroupVm): VElement {
  const { files, selection } = vm;
  const label = plural(files.length, "Show the file", "Show {n} files");
  if (selection === null) {
    return moreView(
      label,
      listView(label, files.length, (i) => plainRow(files[i] as DecisionFileVm)),
    );
  }
  return moreView(
    plural(files.length, "Choose files", "Choose among {n} files"),
    h(
      "div",
      { class: "itsyncs-chosen" },
      h("p", { role: "status" }, selection.words),
      buttonView(selection.all),
      actionsView(selection.buttons.filter((b) => b.style !== "danger")),
    ),
    selection.buttons.filter((b) => b.style === "danger").map(deleteStep),
    listView(label, files.length, (i) => fileRow(files[i] as DecisionFileVm)),
  );
}

/**
 * Deleting is a step of its own. "Restore" and "Delete" were side by side: one slip of a thumb chose
 * the other. Now the owner opens this first, reads what it does, and is asked once more.
 */
function deleteStep(remove: ButtonVm): VElement {
  return moreView(
    "Delete instead",
    h(
      "p",
      { class: "itsyncs-text" },
      "Devices then remove the files. You are asked once more before that.",
    ),
    actionsView([remove]),
  );
}

/** One group: who asked, that nothing is deleted, and one main action: to keep the files. */
function deleteGroupView(vm: DeleteGroupVm): VElement {
  const [main, remove, later] = vm.buttons;
  return h(
    "li",
    { class: "itsyncs-panel", "data-state": vm.state, "data-key": vm.id },
    h(
      "div",
      { class: "itsyncs-panel-head" },
      icon("circle-pause", "itsyncs-tone-attention"),
      h("h3", { class: "itsyncs-panel-title" }, vm.title),
      vm.time === null ? null : timeView(vm.time),
    ),
    h("p", { class: "itsyncs-reason" }, vm.line),
    vm.progress === null
      ? main === undefined || remove === undefined
        ? null
        : h(
            "div",
            { class: "itsyncs-decide" },
            buttonView(main),
            later === undefined ? null : buttonView({ ...later, style: "link" }),
          )
      : progressView(vm.progress),
    h(
      "div",
      { class: "itsyncs-under" },
      vm.files.length === 0 ? null : filesView(vm),
      remove === undefined || vm.progress !== null ? null : deleteStep(remove),
      moreView(
        MORE,
        stateTextView(vm),
        h(
          "p",
          { class: "itsyncs-help" },
          vm.folders.length === 0
            ? `Vault "${vm.vault}".`
            : `Vault "${vm.vault}", in ${vm.folders.join(", ")}.`,
        ),
      ),
    ),
  );
}

function decidedRow(vm: DeleteGroupVm): VElement {
  return rowView({
    key: vm.id,
    icons: [icon(vm.badge.icon)],
    title: vm.title,
    sub: h("span", {}, vm.line),
    end: vm.time === null ? badgeView(vm.badge) : timeView(vm.time),
    act: null,
    more: [stateTextView(vm), filesView(vm)],
  });
}

const FINDING_ACT = ["use-disk-version", "restore-file"];

function findingRow(vm: FindingVm, long: boolean): VElement {
  const act =
    vm.buttons.find((b) => b.style === "main") ??
    vm.buttons.find((b) => b.off === null && FINDING_ACT.includes(b.action.kind)) ??
    null;
  return rowView({
    key: vm.id,
    icons: [],
    title: fileView(vm.path),
    sub: long ? null : vm.state === "held" ? null : h("span", {}, vm.line),
    end: timeView(vm.time),
    act: act === null ? null : rowButtonView(act, vm.path),
    more: long
      ? null
      : [
          stateTextView(vm),
          h("p", { class: "itsyncs-help" }, `Vault "${vm.vault}".`),
          actionsView(vm.buttons.filter((b) => b !== act)),
        ],
  });
}

/** Findings of one kind and state in one panel, with the action for all of them on top. */
function findingsPanel(list: readonly FindingVm[], useAll: ButtonVm | null): VElement {
  const first = list[0] as FindingVm;
  const long = list.length > WINDOW_FROM;
  return h(
    "li",
    { class: "itsyncs-panel", "data-key": `${first.state} ${first.title}` },
    h(
      "div",
      { class: "itsyncs-panel-head" },
      icon("hard-drive", first.state === "held" ? "itsyncs-tone-attention" : ""),
      h(
        "h3",
        { class: "itsyncs-panel-title" },
        first.title,
        list.length === 1 ? null : h("span", { class: "itsyncs-number" }, count(list.length)),
      ),
      badgeView(first.badge),
    ),
    h("p", { class: "itsyncs-reason" }, first.line),
    first.state !== "held" || useAll === null ? null : actionsView([useAll]),
    listView(first.title, list.length, (i) => findingRow(list[i] as FindingVm, long)),
  );
}

function listOf(children: readonly VElement[]): VElement | null {
  return children.length === 0 ? null : h("ul", { class: "itsyncs-list" }, children);
}

export function decisionsView(vm: DecisionsVm): VElement {
  const kinds = new Map<string, FindingVm[]>();
  for (const f of [...vm.heldFindings, ...vm.findings]) {
    const key = `${f.state} ${f.title}`;
    kinds.set(key, [...(kinds.get(key) ?? []), f]);
  }
  const heldKinds = [...kinds.values()].filter((list) => list[0]?.state === "held");
  return h(
    "section",
    { class: "itsyncs-block", "aria-labelledby": "decisions-title" },
    h("h1", { id: "decisions-title", class: "itsyncs-page-title" }, "Decisions"),
    h("h2", { class: "itsyncs-section-title" }, "Deletes to review"),
    vm.emptyDeletes === null ? null : emptyView(vm.emptyDeletes),
    listOf(vm.waiting.map(deleteGroupView)),
    h("h2", { class: "itsyncs-section-title" }, "Changes in the server folder"),
    vm.emptyFindings === null ? null : emptyView(vm.emptyFindings),
    // With several kinds, the action for all of them stands above them.
    heldKinds.length > 1 && vm.useAll !== null ? actionsView([vm.useAll]) : null,
    listOf(
      [...kinds.values()].map((list) =>
        findingsPanel(list, heldKinds.length === 1 ? vm.useAll : null),
      ),
    ),
    vm.decided.length === 0
      ? null
      : h(
          "details",
          { class: "itsyncs-panel itsyncs-closed", open: vm.waiting.length === 0 },
          h(
            "summary",
            {},
            h("h2", { class: "itsyncs-panel-title" }, "Decided"),
            icon("chevron-right", "itsyncs-chevron"),
          ),
          h("ul", { class: "itsyncs-rows" }, vm.decided.map(decidedRow)),
        ),
  );
}
