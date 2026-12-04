/**
 * A device's first sync on the admin page (specs/008-first-vault, sections 7 and 8): the cards the
 * Overview and the Devices page place above their lists, and the undo's list in a sheet.
 *
 * Answers (constitution X): Is my data safe? What is happening now? What do I do?
 */
import type { Action } from "@obsidockd/ui";
import type { FirstSyncCardVm, UndoListVm, UndoRowVm } from "@obsidockd/ui-admin";
import type { ReactNode } from "react";
import { Panel, Path, Rows, Section } from "../components/parts.js";
import { Button, variantOf } from "../components/ui/button.js";
import { Progress } from "../components/ui/feedback.js";
import { Sheet, SheetBody } from "../components/ui/overlay.js";

export const FIRST_SYNC_SECTION = "First syncs";

/** One card for each first sync. Nothing at all when there is none. */
export function FirstSyncCards({
  cards,
  onAction,
}: {
  readonly cards: readonly FirstSyncCardVm[];
  readonly onAction: (action: Action) => void;
}): ReactNode {
  if (cards.length === 0) return null;
  return (
    <Section title={FIRST_SYNC_SECTION}>
      <div className="grid gap-2">
        {cards.map((card) => (
          <Panel key={card.id} className="grid gap-2 p-4">
            <div data-first-sync={card.tone} aria-live={card.tone === "busy" ? "polite" : "off"}>
              <p className="measure font-medium">{card.title}</p>
              {card.part === null ? (
                <p className="measure text-sm text-muted-foreground tabular-nums">{card.line}</p>
              ) : (
                <Progress words={card.line} percent={card.part * 100} />
              )}
              <p className="measure pt-1 text-sm">{card.note}</p>
            </div>
            {card.buttons.length === 0 ? null : (
              <div className="flex flex-wrap gap-2">
                {card.buttons.map((b) => (
                  <Button
                    key={b.action.kind}
                    variant={variantOf(b.style)}
                    off={b.off}
                    onClick={() => onAction(b.action)}
                  >
                    {b.label}
                  </Button>
                ))}
              </div>
            )}
          </Panel>
        ))}
      </div>
    </Section>
  );
}

function PathRows({
  label,
  rows,
}: {
  readonly label: string;
  readonly rows: readonly UndoRowVm[];
}): ReactNode {
  if (rows.length === 0) return null;
  return (
    <Rows label={label}>
      {rows.map((row) => (
        <li key={row.path} className="grid gap-0.5 px-4 py-row">
          <Path path={row.path} />
          <span className="text-sm text-muted-foreground">{row.fate}</span>
        </li>
      ))}
    </Rows>
  );
}

export const UNDO_LIST_LABELS = {
  remove: "Goes to the recycle bin",
  keep: "Stays",
} as const;

/** What the undo's sheet holds: the numbers, what it does not do, and both lists. */
export function UndoListBody({ vm }: { readonly vm: UndoListVm }): ReactNode {
  return (
    <SheetBody>
      <p className="measure" aria-live="polite">
        {vm.lead}
      </p>
      <ul className="measure grid gap-1 text-sm">
        {vm.safe.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <PathRows label={UNDO_LIST_LABELS.remove} rows={vm.remove} />
      <PathRows label={UNDO_LIST_LABELS.keep} rows={vm.keep} />
    </SheetBody>
  );
}

/** The undo's list in a sheet. The safe choice is first; the undo itself waits for the whole list. */
export function UndoSheet({
  vm,
  open,
  onAction,
}: {
  readonly vm: UndoListVm;
  readonly open: boolean;
  readonly onAction: (action: Action) => void;
}): ReactNode {
  const { confirm, cancel } = vm;
  return (
    <Sheet
      open={open}
      onClose={() => onAction(cancel.action)}
      title={vm.title}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant={variantOf(cancel.style)} onClick={() => onAction(cancel.action)}>
            {cancel.label}
          </Button>
          {confirm === null ? null : (
            <Button
              variant={variantOf(confirm.style)}
              off={confirm.off}
              onClick={() => onAction(confirm.action)}
            >
              {confirm.label}
            </Button>
          )}
        </div>
      }
    >
      <UndoListBody vm={vm} />
    </Sheet>
  );
}
