import { ShortcutReader } from "@obsidockd/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AppProvider, useApp } from "./app-state.js";
import { Palette } from "./components/palette.js";
import { Details, ListSkeleton, Problem } from "./components/parts.js";
import { Button } from "./components/ui/button.js";
import { Skeleton } from "./components/ui/feedback.js";
import type { AdminClient } from "./data/client.js";
import { problemWords } from "./refusals.js";
import { Alerts } from "./screens/alerts.js";
import { Conflicts } from "./screens/conflicts.js";
import { Decisions } from "./screens/decisions.js";
import { Deleted } from "./screens/deleted.js";
import { Devices } from "./screens/devices.js";
import { FirstStart } from "./screens/first-start.js";
import { Health } from "./screens/health.js";
import { History } from "./screens/history.js";
import { LostAuthenticator } from "./screens/lost-authenticator.js";
import { Overview } from "./screens/overview.js";
import { SaveCodes } from "./screens/save-codes.js";
import { Settings } from "./screens/settings.js";
import { SHORTCUTS, ShortcutSheet } from "./screens/shortcuts.js";
import { SignIn } from "./screens/sign-in.js";
import { Vaults } from "./screens/vaults.js";
import { PauseBanner, Shell } from "./shell.js";
import {
  LOADING,
  LOCKED,
  LOCKED_DETAILS,
  NOT_OFFERED,
  NOT_OFFERED_DETAILS,
  PAGES,
  type PageName,
} from "./words.js";

const SCREENS: Readonly<Record<PageName, () => ReactNode>> = {
  overview: Overview,
  devices: Devices,
  vaults: Vaults,
  decisions: Decisions,
  conflicts: Conflicts,
  deleted: Deleted,
  history: History,
  alerts: Alerts,
  health: Health,
  settings: Settings,
};

/** How often the page asks again while somebody looks at it. */
const ASK_AGAIN_MS = 20_000;
/** How often it asks whether anything changed: a device that connects is shown within two seconds. */
const CHECK_MS = 1_000;

function Loading({ page }: { readonly page: PageName }): ReactNode {
  return (
    <>
      <h1 tabIndex={-1} className="pb-4 text-xl font-bold tracking-tight outline-none">
        {PAGES[page]}
      </h1>
      {page === "overview" ? (
        <div className="flex gap-4 pb-8">
          <Skeleton className="size-[40px]" />
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-[32px] w-[64%]" />
            <Skeleton className="h-[20px] w-[80%]" />
          </div>
        </div>
      ) : null}
      <ListSkeleton label={LOADING.page} rows={6} />
    </>
  );
}

function Screen(): ReactNode {
  const { snapshot, route, client } = useApp();
  const again = (
    <Button variant="primary" onClick={() => void client.refresh()}>
      Try again
    </Button>
  );
  if (snapshot.facts === null) {
    if (snapshot.phase === "loading") return <Loading page={route.page} />;
    const known =
      snapshot.phase === "not-offered" ? NOT_OFFERED : snapshot.phase === "locked" ? LOCKED : null;
    return (
      <>
        <h1 tabIndex={-1} className="pb-4 text-xl font-bold tracking-tight outline-none">
          {known?.title ?? "The server can't be reached."}
        </h1>
        <Problem
          text={
            known ?? {
              ...problemWords("connection-lost"),
              what: "The server gave no answer.",
              safe: "Nothing was changed. Devices keep the changes they have not sent.",
              todo: "Check that the server is running and that this address is right. Then choose Try again.",
            }
          }
          action={again}
        />
        {known === null ? null : (
          <div className="pt-4">
            <Details lines={known === LOCKED ? LOCKED_DETAILS : NOT_OFFERED_DETAILS} />
          </div>
        )}
      </>
    );
  }
  const Current = SCREENS[route.page];
  return (
    <>
      <PauseBanner />
      <Current key={route.page} />
    </>
  );
}

/** Where the keyboard is after a change of page: at its title, so the next Tab is the first thing. */
function usePageFocus(): void {
  const { route, snapshot } = useApp();
  const first = useRef(true);
  const ready = snapshot.facts !== null;
  useEffect(() => {
    document.title = `${PAGES[route.page]}, ItSyncs`;
    if (first.current) {
      first.current = false;
      return;
    }
    if (!ready) return;
    window.scrollTo(0, 0);
    // What was open gives the focus back when it closes. The title of the new page gets it after that.
    let tries = 0;
    const give = (): void => {
      tries += 1;
      if (document.querySelector("[role=dialog]") !== null && tries < 20)
        timer = setTimeout(give, 50);
      else document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
    };
    let timer = setTimeout(give, 0);
    return () => clearTimeout(timer);
  }, [route.page, ready]);
}

function Keys({ onShortcuts }: { readonly onShortcuts: () => void }): null {
  const app = useApp();
  const latest = useRef(app);
  latest.current = app;
  useEffect(() => {
    const reader = new ShortcutReader(SHORTCUTS);
    const move = (by: 1 | -1): void => {
      const rows = [...document.querySelectorAll<HTMLElement>("main [data-row]")];
      const at = rows.findIndex((r) => r.contains(document.activeElement));
      const to = at < 0 ? (by === 1 ? 0 : rows.length - 1) : at + by;
      rows[Math.max(0, Math.min(rows.length - 1, to))]?.focus();
    };
    const press = (e: KeyboardEvent): void => {
      const now = latest.current;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        now.setPalette(!now.palette);
        return;
      }
      // A dialog has the keyboard to itself.
      if (!now.singleKeys || document.querySelector("[role=dialog],[role=alertdialog]") !== null)
        return;
      const action = reader.read(e);
      if (action === null) return;
      e.preventDefault();
      if (action.kind === "go") now.go((action.target ?? "overview") as PageName);
      else if (action.kind === "next-row") move(1);
      else if (action.kind === "previous-row") move(-1);
      else if (action.kind === "show-shortcuts") onShortcuts();
      else if (action.kind === "find-file") {
        now.go("history");
        setTimeout(() => document.querySelector<HTMLElement>("[data-find]")?.focus(), 50);
      }
    };
    addEventListener("keydown", press);
    return () => removeEventListener("keydown", press);
  }, [onShortcuts]);
  return null;
}

function Frame(): ReactNode {
  const { snapshot, client, codesHeld } = useApp();
  const [shortcuts, setShortcuts] = useState(false);
  const open = useRef(() => setShortcuts(true));
  usePageFocus();
  useEffect(() => {
    void client.refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void client.refresh();
    }, ASK_AGAIN_MS);
    const checks = setInterval(() => {
      if (!document.hidden) void client.check();
    }, CHECK_MS);
    // A window that was covered, or another tab, may have missed a change: it is asked for at once.
    const back = (): void => {
      if (!document.hidden) void client.check();
    };
    document.addEventListener("visibilitychange", back);
    addEventListener("focus", back);
    return () => {
      clearInterval(timer);
      clearInterval(checks);
      document.removeEventListener("visibilitychange", back);
      removeEventListener("focus", back);
    };
  }, [client]);
  if (snapshot.phase === "first-start") return <FirstStart />;
  if (snapshot.phase === "signed-out") return <SignIn />;
  if (snapshot.phase === "save-codes" && !codesHeld) return <SaveCodes />;
  if (snapshot.phase === "lost-authenticator") return <LostAuthenticator />;
  return (
    <>
      <Shell>
        <Screen />
      </Shell>
      <Keys onShortcuts={open.current} />
      <Palette onShortcuts={open.current} />
      <ShortcutSheet open={shortcuts} onClose={() => setShortcuts(false)} />
    </>
  );
}

export function App({ client }: { readonly client: AdminClient }): ReactNode {
  return (
    <AppProvider client={client}>
      <Frame />
    </AppProvider>
  );
}
