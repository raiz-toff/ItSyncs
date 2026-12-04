/**
 * The demo status card (specs/010-languages, section 6): the texts of `texts.ts`, in any language,
 * as one tree. `tools/i18n/demo.mjs` writes it as a page with each language side by side, so the
 * owner can see the plural forms, the digits, the order of words and the right-to-left layout.
 */
import type { Clock } from "../../format.js";
import { type Child, h, type VElement } from "../../tree.js";
import type { Translation } from "../catalog.js";
import type { Translator } from "../translator.js";
import { DEMO } from "./texts.js";

export interface DemoFacts {
  /** Changes waiting to be sent. */
  readonly sending: number;
  /** Changes waiting while offline. */
  readonly offline: number;
  readonly checked: { readonly done: number; readonly total: number };
  readonly transfer: {
    readonly direction: "upload" | "download";
    readonly name: string;
    readonly percent: number;
  };
  readonly neededBytes: number;
  readonly needsAttention: number;
  readonly oldCopies: number;
  readonly skipped: readonly string[];
  readonly kept: { readonly kind: "file" | "folder"; readonly name: string };
  readonly lastCheckMs: number;
  readonly lastSyncMs: number;
}

const line = (text: string): VElement => h("p", { class: "demo-line" }, text);

export function demoCard(
  tr: Translator,
  facts: DemoFacts,
  clock: Clock,
  translation: Translation | null,
): VElement {
  const f = tr.formats;
  const { t } = tr;
  const head: Child[] = [
    h("h2", {}, t(DEMO.title)),
    // i18n-ignore: a language's own name is never translated.
    line(t(DEMO.language, { language: translation?.name ?? "English" })),
    translation?.status === "draft" ? line(t(DEMO.draft)) : null,
  ];
  return h(
    "section",
    { class: "demo-card", lang: tr.locale, dir: tr.direction },
    head,
    h("h3", {}, t(DEMO.syncedLabel)),
    line(t(DEMO.syncedChecked, { when: f.ago(facts.lastCheckMs, clock) })),
    line(t(DEMO.sendingLine, { n: facts.sending })),
    h("h3", {}, t(DEMO.offlineLabel)),
    line(t(DEMO.offlineLine, { n: 0 })),
    line(t(DEMO.offlineLine, { n: facts.offline })),
    line(t(DEMO.checking, facts.checked)),
    line(
      t(DEMO.transfer, {
        direction: facts.transfer.direction,
        name: facts.transfer.name,
        percent: f.percent(facts.transfer.percent),
      }),
    ),
    line(t(DEMO.diskFull, { size: f.size(facts.neededBytes) })),
    h("h3", {}, t(DEMO.needsAttention, { n: facts.needsAttention })),
    line(t(DEMO.kept, facts.kept)),
    line(t(DEMO.skipped, { folders: f.list(facts.skipped) })),
    h(
      "p",
      { class: "demo-buttons" },
      h("button", { type: "button" }, t(DEMO.syncNow)),
      h("button", { type: "button" }, t(DEMO.removeAll, { n: 1 })),
      h("button", { type: "button" }, t(DEMO.removeAll, { n: facts.oldCopies })),
    ),
    line(f.day(facts.lastSyncMs, clock)),
    line(t(DEMO.lastSynced, { date: f.dateTime(facts.lastSyncMs, clock) })),
  );
}

/** Facts that show the hard cases: 0, 1, 2, 5, 21 and large numbers, a long name in Arabic. */
export const DEMO_FACTS: readonly DemoFacts[] = [
  {
    sending: 1,
    offline: 2,
    checked: { done: 1234, total: 56789 },
    transfer: { direction: "upload", name: "Holiday plan.pdf", percent: 45 },
    neededBytes: 2_500_000_000,
    needsAttention: 1,
    oldCopies: 21,
    // i18n-ignore: folder names of a made-up vault.
    skipped: ["Archive", "Media", "Old"],
    kept: { kind: "file", name: "Recipes.md" },
    lastCheckMs: Date.UTC(2026, 10, 29, 13, 5),
    lastSyncMs: Date.UTC(2026, 10, 28, 9, 30),
  },
  {
    sending: 5,
    offline: 22,
    checked: { done: 0, total: 1 },
    transfer: { direction: "download", name: "ملاحظات.md", percent: 100 },
    neededBytes: 512,
    needsAttention: 3,
    oldCopies: 2,
    skipped: ["Daily"],
    kept: { kind: "folder", name: "Projects" },
    lastCheckMs: Date.UTC(2026, 10, 28, 20, 0),
    lastSyncMs: Date.UTC(2026, 10, 29, 13, 9),
  },
];
