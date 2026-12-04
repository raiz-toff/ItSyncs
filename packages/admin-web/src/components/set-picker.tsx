/** The six colour sets, each with a small screen in its own colours. Arrow keys move between them. */
import { healthModel, mooringModel } from "@obsidockd/ui-admin";
import { type ReactNode, useMemo } from "react";
import { useFacts } from "../app-state.js";
import { SETS, type SetId } from "../appearance.js";
import { Logo } from "./logo.js";
import { TONE_TEXT } from "./ui/badge.js";
import { RadioGroup } from "./ui/choice.js";
import { Icon } from "./ui/icon.js";

/** The sentence, the first devices and a button of this page, drawn small. Nothing in it can be used. */
function Mini(): ReactNode {
  const { server } = useFacts();
  const vm = useMemo(() => healthModel(server), [server]);
  const boats = useMemo(
    () =>
      mooringModel(server)
        ?.steps.flatMap((s) => s.boats)
        .slice(-2) ?? [],
    [server],
  );
  return (
    <span aria-hidden="true" className="grid grid-cols-[28px_minmax(0,1fr)] text-start">
      <span className="grid content-start justify-items-center gap-2 border-e border-border bg-card py-2">
        <Logo className="size-[16px]" />
        <span className="h-[4px] w-[12px] rounded-sm bg-accent" />
        <span className="h-[4px] w-[12px] rounded-sm bg-muted" />
        <span className="h-[4px] w-[12px] rounded-sm bg-muted" />
      </span>
      <span className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 bg-background p-2">
        <span className="flex items-center gap-1 text-xs font-bold text-foreground">
          <Icon
            name={vm.tone === "good" ? "circle-check" : "triangle-alert"}
            size="tiny"
            className={TONE_TEXT[vm.tone]}
          />
          <span className="truncate">{vm.sentence}</span>
        </span>
        <span className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1 rounded-sm border border-border bg-card p-1">
          {boats.map((b) => (
            <span
              key={b.id}
              className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
            >
              <Icon
                name={b.tone === "attention" ? "triangle-alert" : "circle-check"}
                size="tiny"
                className={TONE_TEXT[b.tone]}
              />
              <span className="truncate">{b.name}</span>
            </span>
          ))}
          <span className="flex items-center justify-between gap-1">
            <span className="rounded-sm border border-attention-border bg-attention-soft px-1 text-xs text-attention">
              Waits
            </span>
            <span className="rounded-sm bg-primary px-1 text-xs text-primary-foreground">Open</span>
          </span>
        </span>
      </span>
    </span>
  );
}

export function SetPicker({
  value,
  mode,
  onValue,
}: {
  readonly value: SetId;
  readonly mode: "light" | "dark";
  readonly onValue: (set: SetId) => void;
}): ReactNode {
  return (
    <RadioGroup.Root
      aria-label="Colours"
      value={value}
      onValueChange={(v) => onValue(v as SetId)}
      className="grid grid-cols-2 gap-3 sm:grid-cols-3"
      loop
    >
      {SETS.map((set) => (
        <RadioGroup.Item
          key={set.id}
          value={set.id}
          aria-label={set.name}
          data-tile={set.id}
          className="group grid overflow-hidden rounded-md border border-border bg-card text-start data-[state=checked]:border-primary data-[state=checked]:outline-2 data-[state=checked]:outline-primary focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        >
          <span data-set={set.id} data-mode={mode} className="block text-foreground">
            <Mini />
          </span>
          <span className="flex min-h-target items-center gap-2 border-t border-border px-2 text-sm font-medium">
            <span className="flex size-icon flex-none items-center justify-center rounded-full border border-input group-data-[state=checked]:border-primary">
              <span className="hidden size-[12px] rounded-full bg-primary group-data-[state=checked]:block" />
            </span>
            {set.name}
          </span>
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}
