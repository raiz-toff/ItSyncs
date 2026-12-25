import type { Shortcut } from "@obsidockd/ui";
import type { ReactNode } from "react";
import { useApp } from "../app-state.js";
import { SwitchRow } from "../components/ui/choice.js";
import { Sheet } from "../components/ui/overlay.js";

/** Going somewhere and reading. No shortcut decides, removes or changes anything. */
export const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", label: "Next line", action: { kind: "next-row" } },
  { keys: "k", label: "Previous line", action: { kind: "previous-row" } },
  { keys: "g o", label: "Overview", action: { kind: "go", target: "overview" } },
  { keys: "g d", label: "Devices", action: { kind: "go", target: "devices" } },
  { keys: "g v", label: "Vaults", action: { kind: "go", target: "vaults" } },
  { keys: "g c", label: "Decisions", action: { kind: "go", target: "decisions" } },
  { keys: "g x", label: "Conflicts", action: { kind: "go", target: "conflicts" } },
  { keys: "g h", label: "History", action: { kind: "go", target: "history" } },
  { keys: "g f", label: "Deleted files", action: { kind: "go", target: "deleted" } },
  { keys: "g a", label: "Alerts", action: { kind: "go", target: "alerts" } },
  { keys: "g b", label: "Health and backup", action: { kind: "go", target: "health" } },
  { keys: "g s", label: "Settings", action: { kind: "go", target: "settings" } },
  { keys: "/", label: "Find a file in History", action: { kind: "find-file" } },
  { keys: "?", label: "Show the shortcuts", action: { kind: "show-shortcuts" } },
];

export function ShortcutSheet({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  return (
    <Sheet open={open} onClose={onClose} title="Keyboard shortcuts">
      <dl className="rows px-4">
        {[{ keys: "Ctrl K", label: "Find a page, a device or an action" }, ...SHORTCUTS].map(
          (s) => (
            <div key={s.keys} className="flex min-h-target items-center justify-between gap-4">
              <dt>{s.label}</dt>
              <dd className="flex gap-1">
                {s.keys.split(" ").map((k) => (
                  <kbd
                    key={k}
                    className="rounded-xs border border-border bg-muted px-2 py-1 font-mono text-xs font-medium"
                  >
                    {k}
                  </kbd>
                ))}
              </dd>
            </div>
          ),
        )}
      </dl>
      <div className="mt-4 border-t border-border">
        <SwitchRow label="Use single keys" checked={app.singleKeys} onChecked={app.setSingleKeys} />
      </div>
    </Sheet>
  );
}
