/**
 * What every screen can do: send a command and say how it went, do something after a time in which it
 * can be undone, ask a question first, and go to another screen.
 */
import type { ConfirmVm, Tone } from "@obsidockd/ui";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Icon } from "./components/ui/icon.js";
import { Confirm } from "./components/ui/overlay.js";
import { Toaster, type ToastItem } from "./components/ui/toast.js";
import type { AdminClient, Answer, Command, Snapshot } from "./data/client.js";
import type { AdminFacts } from "./data/facts.js";
import { hrefOf, parseRoute, type Route } from "./lib/route.js";
import { problemWords, refusalWords } from "./refusals.js";
import { DONE, type PageName, partly, UNDO } from "./words.js";

/** The time in which a removal can be undone. Nothing is sent before it has passed. */
export const UNDO_MS = 10_000;

export interface Question {
  readonly title: string;
  readonly body: readonly string[];
  readonly more?: ReactNode;
  readonly safe: string;
  readonly act: string;
  readonly destructive: boolean;
  readonly run: () => void;
  /** What the safe choice does, when it does more than close. */
  readonly instead?: () => void;
}

export interface App {
  readonly client: AdminClient;
  readonly snapshot: Snapshot;
  readonly route: Route;
  readonly go: (page: PageName, id?: string | null) => void;
  /** Sends the commands one after another, and says how it went. */
  readonly send: (commands: readonly Command[], doneWords: string) => Promise<boolean>;
  /** The same after a time in which it can be undone. `keys` are shown as waiting until then. */
  readonly sendLater: (
    title: string,
    keys: readonly string[],
    commands: readonly Command[],
    doneWords: string,
  ) => void;
  readonly waiting: ReadonlySet<string>;
  readonly say: (title: string, over?: Partial<ToastItem>) => void;
  readonly ask: (question: Question) => void;
  readonly palette: boolean;
  readonly setPalette: (open: boolean) => void;
  readonly singleKeys: boolean;
  readonly setSingleKeys: (on: boolean) => void;
  /**
   * True while Settings makes new recovery codes: they are on the screen until one is typed back, so
   * the page does not put its "save your codes" step in their place.
   */
  readonly codesHeld: boolean;
  readonly holdCodes: (on: boolean) => void;
}

const Context = createContext<App | null>(null);

export function useApp(): App {
  const app = useContext(Context);
  if (app === null) throw new Error("no app");
  return app;
}

export function useFacts(): AdminFacts {
  const { facts } = useApp().snapshot;
  if (facts === null) throw new Error("no facts");
  return facts;
}

/** A question from the models of `ui-admin`. */
export function questionOf(vm: ConfirmVm, run: () => void): Question {
  return {
    title: vm.title,
    body: vm.body,
    safe: vm.safe.label,
    act: vm.act.label,
    destructive: vm.act.style === "danger",
    run,
  };
}

const KEYS_STORED = "itsyncs-single-keys";

function readKeys(): boolean {
  try {
    return localStorage.getItem(KEYS_STORED) !== "off";
  } catch {
    return true;
  }
}

const hashNow = (): string => location.hash;
const onHash = (listener: () => void): (() => void) => {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
};

export function AppProvider({
  client,
  children,
}: {
  readonly client: AdminClient;
  readonly children: ReactNode;
}): ReactNode {
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  const hash = useSyncExternalStore(onHash, hashNow, () => "");
  const route = useMemo(() => parseRoute(hash), [hash]);
  const [toasts, setToasts] = useState<readonly ToastItem[]>([]);
  const [waiting, setWaiting] = useState<ReadonlySet<string>>(new Set());
  const [question, setQuestion] = useState<Question | null>(null);
  const [asking, setAsking] = useState(false);
  const [palette, setPalette] = useState(false);
  const [singleKeys, setKeys] = useState(readKeys);
  const [codesHeld, holdCodes] = useState(false);
  /** How many sends are on their way. While there is one, the page says so. */
  const [working, setWorking] = useState(0);
  const next = useRef(1);
  /** Toasts that have had their end. Undo also closes one, and only the first of the two counts. */
  const ended = useRef(new Set<number>());

  const say = useCallback((title: string, over: Partial<ToastItem> = {}): void => {
    const item: ToastItem = {
      id: next.current++,
      tone: "good",
      title,
      text: null,
      ms: 6000,
      undo: null,
      gone: null,
      open: true,
      ...over,
    };
    // At most three at once. An older one that waits for a time is never pushed away.
    setToasts((all) => {
      const open = all.filter((t) => t.open);
      const free = open.find((t) => t.gone === null && t.ms !== null);
      const closed =
        open.length >= 3 && free !== undefined
          ? all.map((t) => (t.id === free.id ? { ...t, open: false } : t))
          : all;
      return [...closed, item];
    });
  }, []);

  const tellNot = useCallback(
    (answer: Exclude<Answer, { kind: "done" }>): void => {
      const text =
        answer.kind === "no-answer" ? problemWords("connection-lost") : refusalWords(answer.reason);
      const what = answer.kind === "no-answer" ? "The server gave no answer." : text.what;
      const tone: Tone = "attention";
      say(what, { tone, text: `${text.safe} ${text.todo}`, ms: null });
    },
    [say],
  );

  const send = useCallback(
    async (commands: readonly Command[], doneWords: string): Promise<boolean> => {
      let done = 0;
      setWorking((n) => n + 1);
      try {
        for (const command of commands) {
          const answer = await client.act(command);
          if (answer.kind !== "done") {
            if (done > 0) say(partly(done, commands.length), { tone: "attention", ms: null });
            tellNot(answer);
            return false;
          }
          done += 1;
        }
      } finally {
        setWorking((n) => n - 1);
      }
      say(doneWords);
      return true;
    },
    [client, say, tellNot],
  );

  const sendLater = useCallback<App["sendLater"]>(
    (title, keys, commands, doneWords) => {
      setWaiting((all) => new Set([...all, ...keys]));
      const free = (): void =>
        setWaiting((all) => new Set([...all].filter((k) => !keys.includes(k))));
      say(title, {
        tone: "quiet",
        text: UNDO.notSent,
        ms: UNDO_MS,
        undo: () => {
          free();
          say(UNDO.undone, { ms: 4000 });
        },
        gone: () => {
          void send(commands, doneWords).finally(free);
        },
      });
    },
    [say, send],
  );

  const end = useCallback(
    (id: number): ToastItem | null => {
      const item = toasts.find((t) => t.id === id);
      if (item === undefined || ended.current.has(id)) return null;
      ended.current.add(id);
      setToasts((all) => all.map((t) => (t.id === id ? { ...t, open: false } : t)));
      setTimeout(() => setToasts((all) => all.filter((t) => t.id !== id)), 400);
      return item;
    },
    [toasts],
  );

  const onGone = (id: number): void => end(id)?.gone?.();
  const onUndo = (id: number): void => end(id)?.undo?.();

  // A page that is closed sends nothing, so it asks first while something waits.
  useEffect(() => {
    if (waiting.size === 0) return;
    const stay = (e: BeforeUnloadEvent): void => e.preventDefault();
    addEventListener("beforeunload", stay);
    return () => removeEventListener("beforeunload", stay);
  }, [waiting]);

  const ask = useCallback((q: Question): void => {
    setQuestion(q);
    setAsking(true);
  }, []);

  const app: App = {
    client,
    snapshot,
    route,
    go: (page, id = null) => {
      location.hash = hrefOf(page, id);
    },
    send,
    sendLater,
    waiting,
    say,
    ask,
    palette,
    setPalette,
    codesHeld,
    holdCodes,
    singleKeys,
    setSingleKeys: (on) => {
      setKeys(on);
      try {
        localStorage.setItem(KEYS_STORED, on ? "on" : "off");
      } catch {
        // The choice holds until the page is closed.
      }
    },
  };
  return (
    <Context.Provider value={app}>
      {children}
      {question === null ? null : (
        <Confirm
          open={asking}
          title={question.title}
          body={question.body}
          more={question.more}
          safe={question.safe}
          act={question.act}
          destructive={question.destructive}
          onSafe={() => {
            setAsking(false);
            question.instead?.();
          }}
          onAct={() => {
            setAsking(false);
            question.run();
          }}
        />
      )}
      {working > 0 ? (
        <div
          role="status"
          className="pointer-events-none fixed inset-x-0 top-4 z-[65] flex justify-center px-4"
        >
          <p className="flex min-h-target items-center gap-2 rounded-md border border-input bg-popover px-4 font-medium shadow-float">
            <Icon name="refresh-cw" className="animate-turn text-muted-foreground" />
            Working…
          </p>
        </div>
      ) : null}
      <Toaster items={toasts} onGone={onGone} onUndo={onUndo} />
    </Context.Provider>
  );
}

/** Copies a text, and says so. Without a clipboard it says nothing false. */
export async function copyText(app: App, text: string, said: string = DONE.copied): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    app.say(said, { ms: 3000 });
  } catch {
    app.say("This browser did not copy it. Select the text and copy it.", {
      tone: "attention",
      ms: null,
    });
  }
}
