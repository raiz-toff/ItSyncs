/**
 * Dialog, sheet and confirmation. A sheet comes from the end of the page, and from the bottom on a
 * phone. Each keeps the focus inside, closes with Esc, and gives the focus back.
 */
import { AlertDialog, Dialog } from "radix-ui";
import { type ReactNode, useRef } from "react";
import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";
import { Icon } from "./icon.js";

/** Gives the focus back to where it was. These dialogs have no button of their own that opened them. */
export function useGiveBack(): {
  readonly keep: () => void;
  readonly give: (e: Event) => void;
} {
  const was = useRef<Element | null>(null);
  return {
    keep: () => {
      was.current = document.activeElement;
    },
    give: (e) => {
      e.preventDefault();
      if (was.current instanceof HTMLElement && was.current.isConnected) was.current.focus();
    },
  };
}

const SCRIM =
  "fixed inset-0 z-40 bg-scrim data-[state=open]:animate-in data-[state=closed]:animate-out";

const SHEET = [
  "fixed z-50 flex flex-col bg-popover text-popover-foreground shadow-float outline-none",
  "inset-x-0 bottom-0 max-h-[92dvh] rounded-t-md data-[state=open]:animate-rise data-[state=closed]:animate-sink",
  "sm:inset-y-0 sm:start-auto sm:end-0 sm:max-h-none sm:w-[440px] sm:max-w-[92vw] sm:rounded-none",
  "sm:data-[state=open]:animate-slide sm:data-[state=closed]:animate-unslide",
].join(" ");

const CENTRE = [
  "fixed z-50 flex flex-col bg-popover text-popover-foreground shadow-float outline-none",
  "inset-x-0 bottom-0 max-h-[92dvh] rounded-t-md data-[state=open]:animate-rise data-[state=closed]:animate-sink",
  "sm:inset-x-0 sm:top-[12dvh] sm:bottom-auto sm:mx-auto sm:max-h-[80dvh] sm:w-[480px] sm:rounded-md",
  "sm:data-[state=open]:animate-pop sm:data-[state=closed]:animate-unpop",
].join(" ");

interface PanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  /** Read after the title. Null when the content says it. */
  readonly about?: string | null;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly side?: "end" | "centre";
}

export function Sheet({
  open,
  onClose,
  title,
  about = null,
  children,
  footer,
  side = "end",
}: PanelProps): ReactNode {
  const back = useGiveBack();
  return (
    <Dialog.Root open={open} onOpenChange={(o) => (o ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className={SCRIM} />
        <Dialog.Content
          className={side === "end" ? SHEET : CENTRE}
          data-level="sheet"
          onCloseAutoFocus={back.give}
          onOpenAutoFocus={(e) => {
            // A form starts in its first field. Anything else starts at its title.
            back.keep();
            const box = e.currentTarget as HTMLElement;
            const field = box.querySelector<HTMLElement>("form input");
            e.preventDefault();
            (field ?? box).focus({ preventScroll: true });
          }}
          {...(about === null ? { "aria-describedby": undefined } : {})}
        >
          <div className="flex items-center gap-2 border-b border-border py-1 ps-4 pe-1">
            <Dialog.Title className="min-w-0 flex-1 text-md font-bold">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="icon">
                <Icon name="x" />
                <span className="sr-only">Close</span>
              </Button>
            </Dialog.Close>
          </div>
          {about === null ? null : (
            <Dialog.Description className="measure px-4 pt-3 text-muted-foreground">
              {about}
            </Dialog.Description>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto" data-scroll="">
            {children}
          </div>
          {footer === undefined ? null : (
            <div className="safe-bottom border-t border-border">
              <div className="p-4">{footer}</div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface ConfirmProps {
  readonly open: boolean;
  readonly title: string;
  readonly body: readonly string[];
  readonly more?: ReactNode;
  readonly safe: string;
  readonly act: string;
  /** True: the action removes something. Then it stands far from the safe choice. */
  readonly destructive: boolean;
  readonly busy?: boolean;
  readonly onSafe: () => void;
  readonly onAct: () => void;
}

/** The question before something that matters. The first focus is on the way out. */
export function Confirm(p: ConfirmProps): ReactNode {
  const safe = useRef<HTMLButtonElement>(null);
  const back = useGiveBack();
  const act = (
    <Button
      variant={p.destructive ? "destructive" : "primary"}
      onClick={p.onAct}
      off={p.busy === true ? "It is being done." : null}
      className="max-sm:w-full"
    >
      {p.act}
    </Button>
  );
  const out = (
    <Button
      ref={safe}
      variant={p.destructive ? "primary" : "plain"}
      onClick={p.onSafe}
      className="max-sm:w-full"
    >
      {p.safe}
    </Button>
  );
  return (
    <AlertDialog.Root open={p.open} onOpenChange={(o) => (o ? undefined : p.onSafe())}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={SCRIM} />
        <AlertDialog.Content
          className={CENTRE}
          data-level="confirm"
          onCloseAutoFocus={back.give}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            back.keep();
            safe.current?.focus();
          }}
        >
          <div className="min-h-0 overflow-y-auto p-4" data-scroll="">
            <AlertDialog.Title className="text-lg font-bold">{p.title}</AlertDialog.Title>
            <AlertDialog.Description asChild>
              <div className="measure grid gap-2 pt-2 text-muted-foreground">
                {p.body.map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </div>
            </AlertDialog.Description>
            {p.more}
          </div>
          <div className="safe-bottom border-t border-border">
            {p.destructive ? (
              <div className="flex flex-col gap-8 p-4 sm:flex-row sm:justify-between">
                {act}
                {out}
              </div>
            ) : (
              <div className="flex flex-col-reverse gap-2 p-4 sm:flex-row sm:justify-end">
                {out}
                {act}
              </div>
            )}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export function SheetBody({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}): ReactNode {
  return <div className={cn("grid gap-4 p-4", className)}>{children}</div>;
}
