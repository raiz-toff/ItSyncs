/**
 * Application shell: precision sidebar on desktop, top bar + thumb-reach tab bar on mobile,
 * non-dismissible sync-pause banner, and zero-layout-shift offline status bar.
 */
import { count, type IconName, plural } from "@obsidockd/ui";
import {
  adoptVolumeModel,
  bannerModel,
  confirmDeviceListModel,
  confirmRestoreModel,
  healthModel,
} from "@obsidockd/ui-admin";
import { type ReactNode, useState } from "react";
import { questionOf, useApp } from "./app-state.js";
import { Logo } from "./components/logo.js";
import { TONE_TEXT } from "./components/ui/badge.js";
import { Button, variantOf } from "./components/ui/button.js";
import { Icon } from "./components/ui/icon.js";
import { Sheet } from "./components/ui/overlay.js";
import type { AdminFacts } from "./data/facts.js";
import { cn } from "./lib/cn.js";
import { decisionsOf } from "./lib/decide.js";
import { hrefOf } from "./lib/route.js";
import { DONE, PAGES, type PageName } from "./words.js";

export const PAGE_ICON: Readonly<Record<PageName, IconName>> = {
  overview: "layout-dashboard",
  devices: "laptop",
  vaults: "folder",
  decisions: "circle-pause",
  conflicts: "files",
  deleted: "trash-2",
  history: "history",
  alerts: "triangle-alert",
  health: "activity",
  settings: "settings",
};

const GROUPS: readonly { readonly label: string; readonly pages: readonly PageName[] }[] = [
  { label: "Workspace", pages: ["overview", "devices", "vaults"] },
  { label: "Operations", pages: ["decisions", "conflicts", "alerts"] },
  { label: "System", pages: ["history", "deleted", "health", "settings"] },
];
const TABS: readonly PageName[] = ["overview", "devices", "decisions", "history"];
const REST: readonly PageName[] = [
  "vaults",
  "conflicts",
  "deleted",
  "alerts",
  "health",
  "settings",
];

/** Pending decision/conflict counts for sidebar and tab badges. */
export function waitingOn(
  facts: AdminFacts | null,
): Partial<Record<PageName, readonly [number, string]>> {
  if (facts === null) return {};
  const decisions = decisionsOf(facts.server).total;
  const conflicts = facts.conflicts?.length ?? 0;
  return {
    ...(decisions > 0
      ? { decisions: [decisions, plural(decisions, "{n} waiting", "{n} waiting")] as const }
      : {}),
    ...(conflicts > 0 ? { conflicts: [conflicts, `${count(conflicts)} to look at`] as const } : {}),
  };
}

function Count({
  value,
  className,
}: {
  readonly value: readonly [number, string] | undefined;
  readonly className?: string;
}): ReactNode {
  if (value === undefined) return null;
  return (
    <span
      className={cn(
        "rounded-full border border-attention-border bg-attention-soft px-2 text-xs font-semibold whitespace-nowrap text-attention tabular-nums",
        className,
      )}
    >
      <span aria-hidden="true">{value[0] > 999 ? "999+" : count(value[0])}</span>
      <span className="sr-only">{value[1]}</span>
    </span>
  );
}

function NavLink({
  page,
  waiting,
}: {
  readonly page: PageName;
  readonly waiting?: readonly [number, string] | undefined;
}): ReactNode {
  const { route } = useApp();
  return (
    <a
      href={hrefOf(page)}
      aria-current={route.page === page ? "page" : undefined}
      className="flex min-h-target items-center gap-3 rounded-sm border border-transparent px-3 text-base font-medium text-muted-foreground hover:bg-hover hover:text-foreground aria-[current=page]:border-border aria-[current=page]:bg-card aria-[current=page]:font-semibold aria-[current=page]:text-foreground aria-[current=page]:shadow-lift"
    >
      <Icon name={PAGE_ICON[page]} size="small" />
      <span className="min-w-0 flex-1">{PAGES[page]}</span>
      <Count value={waiting} />
    </a>
  );
}

function Side(): ReactNode {
  const { snapshot, setPalette } = useApp();
  const waiting = waitingOn(snapshot.facts);
  const health = snapshot.facts === null ? null : healthModel(snapshot.facts.server);
  const version = snapshot.facts?.settings.version ?? null;
  return (
    <header className="sticky top-0 hidden h-dvh flex-col border-e border-border bg-sidebar p-3 md:flex">
      <div className="flex items-center justify-between gap-2 px-1">
        <a
          href={hrefOf("overview")}
          className="flex min-h-target min-w-target items-center gap-2 rounded-sm px-2 text-md font-semibold tracking-tight text-foreground hover:bg-hover"
        >
          <Logo className="size-[24px]" />
          <span>ItSyncs</span>
        </a>
        {health === null ? null : (
          <span
            aria-hidden="true"
            className="flex items-center gap-1 rounded-full border border-border bg-card px-2 py-1 text-xs font-medium text-muted-foreground"
          >
            <Icon
              name={health.tone === "good" ? "circle-check" : "triangle-alert"}
              size="tiny"
              className={TONE_TEXT[health.tone]}
            />
            <span>{health.tone === "good" ? "Active" : "Check"}</span>
          </span>
        )}
      </div>
      <div className="pt-3">
        <Button
          variant="plain"
          onClick={() => setPalette(true)}
          className="w-full justify-start px-3 font-normal text-muted-foreground"
        >
          <Icon name="search" size="small" />
          <span className="flex-1 text-start">Find…</span>
          <kbd className="rounded-xs border border-border bg-muted px-1 font-mono text-xs text-muted-foreground">
            Ctrl K
          </kbd>
        </Button>
      </div>
      <nav aria-label="Main" className="mt-4 min-h-0 flex-1 overflow-y-auto" data-scroll="">
        {GROUPS.map((group) => (
          <div key={group.label} className="pb-4">
            <p className="px-3 pb-1 text-xs font-semibold text-subtle">{group.label}</p>
            <ul className="grid gap-1">
              {group.pages.map((page) => (
                <li key={page}>
                  <NavLink page={page} waiting={waiting[page]} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="border-t border-border px-3 pt-3">
        {version === null ? null : (
          <p className="font-mono text-xs text-muted-foreground tabular-nums">Server v{version}</p>
        )}
        <p className="text-xs text-subtle">Not affiliated with Obsidian.</p>
      </div>
    </header>
  );
}

function Tabs(): ReactNode {
  const { snapshot, route } = useApp();
  const [more, setMore] = useState(false);
  const waiting = waitingOn(snapshot.facts);
  const tab =
    "relative flex min-h-[56px] w-full flex-col items-center justify-center gap-1 text-xs font-medium text-muted-foreground aria-[current=page]:font-semibold aria-[current=page]:text-foreground";
  const inRest = REST.includes(route.page);
  return (
    <>
      <nav
        aria-label="Main"
        className="safe-bottom fixed inset-x-0 bottom-0 z-20 border-t border-border bg-card md:hidden"
      >
        <ul className="grid grid-cols-5">
          {TABS.map((page) => (
            <li key={page}>
              <a
                href={hrefOf(page)}
                aria-current={route.page === page ? "page" : undefined}
                className={tab}
              >
                <Icon name={PAGE_ICON[page]} size="small" />
                <span>{PAGES[page]}</span>
                <Count
                  value={waiting[page]}
                  className="absolute end-px top-px sm:end-auto sm:start-1/2 sm:ms-2"
                />
              </a>
            </li>
          ))}
          <li>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-current={inRest ? "page" : undefined}
              onClick={() => setMore(true)}
              className={tab}
            >
              <Icon name="ellipsis" size="small" />
              <span>More</span>
              <Count
                value={waiting.conflicts}
                className="absolute end-px top-px sm:end-auto sm:start-1/2 sm:ms-2"
              />
            </button>
          </li>
        </ul>
      </nav>
      <Sheet open={more} onClose={() => setMore(false)} title="More">
        <ul className="grid gap-1 p-2">
          {REST.map((page) => (
            <li key={page} onClickCapture={() => setMore(false)}>
              <NavLink page={page} waiting={waiting[page]} />
            </li>
          ))}
        </ul>
      </Sheet>
    </>
  );
}

function TopBar(): ReactNode {
  const { setPalette } = useApp();
  return (
    <header className="sticky top-0 z-20 flex items-center gap-2 border-b border-border bg-card ps-4 pe-1 md:hidden">
      <Logo className="size-[22px]" />
      <span className="flex-1 font-semibold tracking-tight">ItSyncs</span>
      <Button variant="icon" onClick={() => setPalette(true)}>
        <Icon name="search" />
        <span className="sr-only">Find</span>
      </Button>
    </header>
  );
}

/** Why sync is paused, what is kept safe, and the primary action to resolve it. */
export function PauseBanner(): ReactNode {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const { facts } = app.snapshot;
  const vm = facts === null ? null : bannerModel(facts.server);
  if (vm === null || facts === null) return null;
  const run = (kind: string): void => {
    if (kind === "go-devices") app.go("devices");
    if (kind === "go-recovery-steps") app.go("health", "recovery");
    if (kind === "ask-confirm-restore") {
      app.ask(
        questionOf(
          confirmRestoreModel(),
          () => void app.send([{ kind: "confirm-restore" }], DONE.confirmed),
        ),
      );
    }
    if (kind === "ask-adopt-volume") {
      app.ask(
        questionOf(
          adoptVolumeModel([]),
          () => void app.send([{ kind: "adopt-volume" }], DONE.confirmed),
        ),
      );
    }
    if (kind === "ask-confirm-device-list") {
      app.ask({
        ...questionOf(
          confirmDeviceListModel(facts.server.devices.length),
          () => void app.send([{ kind: "confirm-device-list" }], DONE.confirmed),
        ),
        instead: () => app.go("devices"),
      });
    }
  };
  const main = vm.buttons[0];
  return (
    <section
      aria-labelledby="pause-title"
      data-panel=""
      className="mb-6 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-4 rounded-lg border border-attention-border bg-attention-soft p-4 shadow-lift"
    >
      <Icon name="circle-pause" className="text-attention" />
      <div className="measure">
        <h2 id="pause-title" className="font-semibold">
          {vm.title}
        </h2>
        <p>{vm.line}</p>
      </div>
      <div className="col-start-2 flex flex-wrap gap-2">
        {main === undefined ? null : (
          <Button variant={variantOf(main.style)} onClick={() => run(main.action.kind)}>
            {main.label}
          </Button>
        )}
        <Button variant="plain" onClick={() => setOpen(true)}>
          What this means
        </Button>
      </div>
      <Sheet open={open} onClose={() => setOpen(false)} title="What this means">
        <div className="measure grid gap-2 p-4">
          <p>{vm.what}</p>
          <p className="text-muted-foreground">{vm.safe}</p>
          <p className="text-muted-foreground">{vm.todo}</p>
        </div>
      </Sheet>
    </section>
  );
}

/** Floating offline indicator so connection drops never cause layout shifts. */
function OfflineBar(): ReactNode {
  const { snapshot, client } = useApp();
  if (!snapshot.offline || snapshot.facts === null) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-0 bottom-[64px] z-20 mx-auto flex w-[560px] max-w-full animate-in items-center gap-3 px-4 md:bottom-4"
    >
      <div className="flex w-full items-center gap-3 rounded-lg border border-border bg-popover py-1 ps-4 pe-2 shadow-float">
        <Icon name="cloud-off" className="text-muted-foreground" />
        <p className="measure flex-1 py-2 text-sm">
          <span className="block font-semibold">Lost the connection to the server.</span>
          <span className="block text-muted-foreground">
            This page shows what was loaded
            {snapshot.loadedAt === null ? " before." : ` at ${snapshot.loadedAt}.`}
          </span>
        </p>
        <Button variant="quiet" onClick={() => void client.refresh()}>
          Try again
        </Button>
      </div>
    </div>
  );
}

export function Shell({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <div className="min-h-dvh md:grid md:grid-cols-[248px_minmax(0,1fr)]">
      <button
        type="button"
        onClick={() => document.querySelector<HTMLElement>("main h1")?.focus()}
        className="fixed start-4 top-[-100px] z-[70] flex min-h-target items-center rounded-sm bg-primary px-4 font-semibold text-primary-foreground shadow-float focus:top-4"
      >
        Skip to content
      </button>
      <Side />
      <TopBar />
      <main id="main" className="min-w-0 px-4 pt-4 md:px-8 md:pt-8">
        <div className="mx-auto max-w-[1120px]">{children}</div>
        <div className="h-[140px]" />
      </main>
      <Tabs />
      <OfflineBar />
    </div>
  );
}
