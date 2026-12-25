/** Command palette (Ctrl+K / Cmd+K): navigate pages, devices, vaults, and appearance modes. */
import { count } from "@obsidockd/ui";
import { deviceName, KIND_ICON } from "@obsidockd/ui-admin";
import { Command } from "cmdk";
import { Dialog } from "radix-ui";
import { type ReactNode, useState } from "react";
import { useApp } from "../app-state.js";
import { type Mode, SETS, setAppearance } from "../appearance.js";
import { PAGE_ICON } from "../shell.js";
import { PAGES, type PageName } from "../words.js";
import { Icon } from "./ui/icon.js";
import { useGiveBack } from "./ui/overlay.js";

const ITEM =
  "flex min-h-target cursor-pointer items-center gap-3 rounded-sm px-3 text-base data-[selected=true]:bg-hover";
const GROUP =
  "p-2 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-subtle";

const MOST = 50;

export function Palette({ onShortcuts }: { readonly onShortcuts: () => void }): ReactNode {
  const app = useApp();
  const [find, setFind] = useState("");
  const back = useGiveBack();
  const facts = app.snapshot.facts;
  const text = find.trim().toLowerCase();
  const devices = (facts?.server.devices ?? []).filter((d) =>
    deviceName(d).toLowerCase().includes(text),
  );
  const run = (what: () => void) => (): void => {
    app.setPalette(false);
    setFind("");
    what();
  };
  const modes: readonly (readonly [Mode, string])[] = [
    ["light", "Theme: Light mode"],
    ["dark", "Theme: Dark mode"],
    ["system", "Theme: Match system"],
  ];
  return (
    <Dialog.Root
      open={app.palette}
      onOpenChange={(open) => {
        app.setPalette(open);
        if (!open) setFind("");
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-scrim data-[state=open]:animate-in data-[state=closed]:animate-out" />
        <Dialog.Content
          aria-describedby={undefined}
          data-level="palette"
          onOpenAutoFocus={back.keep}
          onCloseAutoFocus={back.give}
          className="fixed inset-x-0 top-0 z-50 mx-auto w-full overflow-hidden border-b border-border bg-popover text-popover-foreground shadow-float outline-none data-[state=open]:animate-pop data-[state=closed]:animate-unpop sm:top-[12dvh] sm:w-[560px] sm:rounded-lg sm:border"
        >
          <Dialog.Title className="sr-only">Find</Dialog.Title>
          <Command label="Find" loop>
            <div className="flex items-center gap-3 border-b border-border px-4">
              <Icon name="search" className="text-muted-foreground" />
              <Command.Input
                value={find}
                onValueChange={setFind}
                placeholder="Find a page, device, vault, or action…"
                className="min-h-[52px] min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-subtle"
              />
              <kbd className="hidden rounded-xs border border-border bg-muted px-2 py-1 font-mono text-xs text-muted-foreground sm:inline-block">
                Esc
              </kbd>
            </div>
            <Command.List className="max-h-[56dvh] overflow-y-auto" data-scroll="">
              <Command.Empty className="px-4 py-8 text-muted-foreground">
                Nothing matches &quot;{find}&quot;.
              </Command.Empty>
              <Command.Group heading="Pages" className={GROUP}>
                {(Object.keys(PAGES) as PageName[]).map((page) => (
                  <Command.Item
                    key={page}
                    value={`page ${PAGES[page]}`}
                    onSelect={run(() => app.go(page))}
                    className={ITEM}
                  >
                    <Icon name={PAGE_ICON[page]} size="small" className="text-muted-foreground" />
                    <span className="flex-1">{PAGES[page]}</span>
                  </Command.Item>
                ))}
              </Command.Group>
              {devices.length === 0 ? null : (
                <Command.Group heading="Devices" className={GROUP}>
                  {devices.slice(0, MOST).map((d) => (
                    <Command.Item
                      key={`${d.state.device} ${d.state.vault}`}
                      value={`device ${deviceName(d)} ${d.state.device}`}
                      onSelect={run(() => app.go("devices", d.state.device))}
                      className={ITEM}
                    >
                      <Icon
                        name={d.kind === null ? "monitor" : KIND_ICON[d.kind]}
                        size="small"
                        className="text-muted-foreground"
                      />
                      <span className="min-w-0 truncate">{deviceName(d)}</span>
                    </Command.Item>
                  ))}
                  {devices.length <= MOST ? null : (
                    <p className="px-3 py-2 text-sm text-muted-foreground">
                      {count(devices.length - MOST)} more. Type a part of the name.
                    </p>
                  )}
                </Command.Group>
              )}
              {facts === null ? null : (
                <Command.Group heading="Vaults" className={GROUP}>
                  {facts.server.vaults.slice(0, MOST).map((v) => (
                    <Command.Item
                      key={v.id}
                      value={`vault ${v.name}`}
                      onSelect={run(() => app.go("vaults", v.id))}
                      className={ITEM}
                    >
                      <Icon name="folder" size="small" className="text-muted-foreground" />
                      <span className="min-w-0 truncate">{v.name}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading="Interface" className={GROUP}>
                {modes.map(([mode, label]) => (
                  <Command.Item
                    key={mode}
                    value={label}
                    onSelect={run(() => setAppearance({ mode }))}
                    className={ITEM}
                  >
                    <Icon name="settings" size="small" className="text-muted-foreground" />
                    {label}
                  </Command.Item>
                ))}
                {SETS.map((set) => (
                  <Command.Item
                    key={set.id}
                    value={`theme colours ${set.name}`}
                    onSelect={run(() => setAppearance({ set: set.id }))}
                    className={ITEM}
                  >
                    <Icon name="settings" size="small" className="text-muted-foreground" />
                    Colours: {set.name}
                  </Command.Item>
                ))}
                <Command.Item
                  value="keyboard shortcuts"
                  onSelect={run(onShortcuts)}
                  className={ITEM}
                >
                  <Icon name="keyboard" size="small" className="text-muted-foreground" />
                  Keyboard shortcuts
                </Command.Item>
              </Command.Group>
            </Command.List>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
