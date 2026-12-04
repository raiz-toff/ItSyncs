import type { Tone } from "@obsidockd/ui";
import { Toast } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { TONE_TEXT } from "./badge.js";
import { Button } from "./button.js";
import { Icon } from "./icon.js";

export interface ToastItem {
  readonly id: number;
  readonly tone: Tone;
  readonly title: string;
  readonly text: string | null;
  /** Null: it stays until it is closed. */
  readonly ms: number | null;
  readonly undo: (() => void) | null;
  /** Runs when it goes and was not undone. */
  readonly gone: (() => void) | null;
  readonly open: boolean;
}

const ICON = {
  good: "circle-check",
  busy: "refresh-cw",
  quiet: "info",
  attention: "triangle-alert",
  stopped: "octagon-x",
  info: "info",
} as const;

/** The time stops while the pointer or the focus is on it, so nobody is hurried while reading. */
export function Toaster({
  items,
  onGone,
  onUndo,
}: {
  readonly items: readonly ToastItem[];
  readonly onGone: (id: number) => void;
  readonly onUndo: (id: number) => void;
}): ReactNode {
  return (
    <Toast.Provider swipeDirection="down" label="Message">
      {items.map((t) => (
        <Toast.Root
          key={t.id}
          open={t.open}
          duration={t.ms ?? Number.POSITIVE_INFINITY}
          type={t.tone === "attention" || t.tone === "stopped" ? "foreground" : "background"}
          onOpenChange={(open) => (open ? undefined : onGone(t.id))}
          className="flex items-center gap-3 rounded-md border border-input bg-popover py-1 ps-4 pe-1 text-popover-foreground shadow-float data-[state=open]:animate-pop data-[state=closed]:animate-unpop"
        >
          <Icon name={ICON[t.tone]} className={TONE_TEXT[t.tone]} />
          <div className="measure min-w-0 flex-1 py-2">
            <Toast.Title className="font-medium">{t.title}</Toast.Title>
            {t.text === null ? null : (
              <Toast.Description className="text-sm text-muted-foreground">
                {t.text}
              </Toast.Description>
            )}
          </div>
          {t.undo === null ? null : (
            <Toast.Action altText="Undo" asChild>
              <Button variant="quiet" className="font-bold" onClick={() => onUndo(t.id)}>
                Undo
              </Button>
            </Toast.Action>
          )}
          <Toast.Close asChild>
            <Button variant="icon">
              <Icon name="x" />
              <span className="sr-only">Close</span>
            </Button>
          </Toast.Close>
        </Toast.Root>
      ))}
      <Toast.Viewport
        className={cn(
          "fixed inset-x-0 bottom-[76px] z-[60] mx-auto grid w-[480px] max-w-full gap-2 px-4 outline-none",
          "md:bottom-4",
        )}
      />
    </Toast.Provider>
  );
}
