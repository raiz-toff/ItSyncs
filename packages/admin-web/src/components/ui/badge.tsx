import type { BadgeVm, Tone } from "@obsidockd/ui";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { Icon } from "./icon.js";

/** The shape, the word and the colour each say the state. The word is never left out. */
const TONE: Readonly<Record<Tone, string>> = {
  good: "border-good-border bg-good-soft text-good",
  busy: "border-border bg-muted text-muted-foreground",
  quiet: "border-border bg-muted text-muted-foreground",
  attention: "border-attention-border bg-attention-soft text-attention",
  stopped: "border-stopped-border bg-stopped-soft text-stopped",
  info: "border-info-border bg-info-soft text-info",
};

export const TONE_TEXT: Readonly<Record<Tone, string>> = {
  good: "text-good",
  busy: "text-muted-foreground",
  quiet: "text-muted-foreground",
  attention: "text-attention",
  stopped: "text-stopped",
  info: "text-info",
};

export function Badge({ tone, icon, word }: BadgeVm): ReactNode {
  return (
    <span
      data-slot="badge"
      data-tone={tone}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-sm border px-2 text-sm font-medium",
        TONE[tone],
      )}
    >
      <Icon name={icon} size="small" />
      <span className="sr-only">Status: </span>
      <span className="min-w-0">{word}</span>
    </span>
  );
}
