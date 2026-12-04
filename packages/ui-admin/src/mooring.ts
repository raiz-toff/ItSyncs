/**
 * Where each device stands: a line that ends at the newest change, with a mark for each device
 * (components.md 10). It is counted in changes, never in time (FR-115).
 *
 * Answers (constitution X): Is it synced?
 */

import type { IconName, Tone } from "@obsidockd/ui";
import {
  actionsView,
  type ButtonVm,
  button,
  count,
  h,
  icon,
  plural,
  type VElement,
} from "@obsidockd/ui";
import { deviceName, deviceStateKind, KIND_ICON } from "./devices.js";
import type { DeviceFacts, ServerFacts } from "./facts.js";

export const STEPS = ["away", "thousands", "hundreds", "tens", "few", "current"] as const;
export type StepId = (typeof STEPS)[number];

export interface MooringVm {
  readonly title: string;
  /** The picture in words. */
  readonly summary: string;
  readonly steps: readonly {
    readonly id: StepId;
    readonly label: string;
    readonly boats: readonly {
      readonly id: string;
      readonly name: string;
      readonly icon: IconName;
      readonly tone: Tone;
    }[];
    readonly more: number;
  }[];
  /** Devices whose place is not known. */
  readonly elsewhere: string | null;
  readonly button: ButtonVm;
}

const LABEL: Readonly<Record<StepId, string>> = {
  away: "Away too long",
  thousands: "1,000 or more changes behind",
  hundreds: "100 to 999 changes behind",
  tens: "10 to 99 changes behind",
  few: "1 to 9 changes behind",
  current: "Up to date",
};

/** Names shown in one place. The rest are a number. */
const SHOWN = 4;

function stepOf(device: DeviceFacts): StepId | null {
  const { lag, lastContactAt, flags } = device.state;
  if (flags.includes("beyond-retention")) return "away";
  if (lag === null || lastContactAt === null) return null;
  if (lag === 0) return "current";
  return lag < 10 ? "few" : lag < 100 ? "tens" : lag < 1000 ? "hundreds" : "thousands";
}

/** Null when there is no device. */
export function mooringModel(facts: ServerFacts): MooringVm | null {
  // An older entry of a device that was connected again stands nowhere: the newer one does.
  const shown = facts.devices.filter((d) => deviceStateKind(d) !== "connected-again");
  if (shown.length === 0) return null;
  const places = shown.map((device) => ({ device, step: stepOf(device) }));
  const fresh = shown.filter((d) => deviceStateKind(d) === "never-seen");
  const unknown = places.filter((p) => p.step === null).length - fresh.length;
  const again = facts.devices.length - shown.length;
  const steps = STEPS.map((id) => {
    const here = places.filter((p) => p.step === id).map((p) => p.device);
    return {
      id,
      label: LABEL[id],
      boats: here.slice(0, SHOWN).map((device) => ({
        id: `${device.state.device} ${device.state.vault}`,
        name: deviceName(device),
        icon: device.kind === null ? ("monitor" as const) : KIND_ICON[device.kind],
        tone: toneOf(device),
      })),
      more: Math.max(0, here.length - SHOWN),
    };
  });
  const said = steps.flatMap((step) => {
    const n = step.boats.length + step.more;
    return n === 0 ? [] : [`${step.label}: ${count(n)}.`];
  });
  const names = fresh.slice(0, SHOWN).map((d) => `"${deviceName(d)}"`);
  if (fresh.length > SHOWN) names.push(`${count(fresh.length - SHOWN)} more`);
  const elsewhere = [
    fresh.length === 0
      ? null
      : `${plural(
          fresh.length,
          "Connected, has not synced yet: ",
          "Connected, have not synced yet: ",
        )}${names.join(", ")}.`,
    unknown <= 0
      ? null
      : plural(
          unknown,
          "{n} device has not said yet which changes it has.",
          "{n} devices have not said yet which changes they have.",
        ),
    again === 0
      ? null
      : plural(
          again,
          "{n} older entry of a device that was connected again can be removed.",
          "{n} older entries of devices that were connected again can be removed.",
        ),
  ].filter((line) => line !== null);
  return {
    title: "Where each device stands",
    summary: said.join(" "),
    steps,
    elsewhere: elsewhere.length === 0 ? null : elsewhere.join(" "),
    button: button("See all devices", { kind: "go-devices" }, "link"),
  };
}

function toneOf(device: DeviceFacts): Tone {
  switch (deviceStateKind(device)) {
    case "up-to-date":
      return "good";
    case "behind":
    case "suspended":
      return "attention";
    default:
      return "quiet";
  }
}

const TONE_ICON = { good: "circle-check", attention: "triangle-alert" } as const;

/** The picture is extra: the same facts are on the Devices page, and the summary is read instead. */
export function mooringView(vm: MooringVm): VElement {
  return h(
    "section",
    { class: "itsyncs-panel", "aria-labelledby": "mooring-title" },
    h(
      "div",
      { class: "itsyncs-panel-head" },
      h("h2", { id: "mooring-title", class: "itsyncs-panel-title" }, vm.title),
      actionsView([vm.button]),
    ),
    h("p", { class: "itsyncs-sr" }, vm.summary),
    h(
      "div",
      { class: "itsyncs-quay", "aria-hidden": "true" },
      vm.steps.map((step) =>
        h(
          "div",
          {
            class: `itsyncs-berth${step.boats.length === 0 ? " is-empty" : ""}`,
            "data-step": step.id,
          },
          h(
            "div",
            { class: "itsyncs-boats" },
            step.boats.map((boat) =>
              h(
                "span",
                { class: `itsyncs-boat itsyncs-boat-${boat.tone}`, "data-key": boat.id },
                icon(
                  boat.tone === "good" || boat.tone === "attention"
                    ? TONE_ICON[boat.tone]
                    : boat.icon,
                  `itsyncs-tone-${boat.tone}`,
                ),
                h("span", {}, boat.name),
              ),
            ),
            step.more === 0
              ? null
              : h(
                  "span",
                  { class: "itsyncs-help" },
                  plural(step.more, "and {n} more", "and {n} more"),
                ),
          ),
          h("span", { class: "itsyncs-bollard" }),
          h("span", { class: "itsyncs-berth-label" }, step.label),
        ),
      ),
    ),
    vm.elsewhere === null ? null : h("p", { class: "itsyncs-reason" }, vm.elsewhere),
  );
}
