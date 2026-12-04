/**
 * Recovery codes, made and saved in one go: the codes are asked for, shown once with ways to keep
 * them, and one of them is typed back. The first start, the step after a sign-in and Settings all use
 * it. Answers (constitution X): What do I do? What went wrong?
 */
import { exactTime } from "@obsidockd/ui";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { copyText, useApp } from "../app-state.js";
import { CODES, SIGN_IN } from "../words.js";
import { Button } from "./ui/button.js";
import { Field } from "./ui/field.js";
import { Icon } from "./ui/icon.js";

const BUSY = "The answer is on its way.";

/** What a text file of the codes holds: enough to know, years later, what they are for. */
export function codesFile(codes: readonly string[], made: string, address: string | null): string {
  return [
    CODES.made(made),
    ...(address === null ? [] : [address]),
    "",
    ...codes,
    "",
    ...CODES.fileNotes,
    "",
  ].join("\n");
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // After the browser has taken it.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

interface Props {
  /** Codes made a moment ago. Without them the owner asks for a set first. */
  readonly initial?: readonly string[] | null;
  /** What is said before any code is made. */
  readonly intro: readonly string[];
  /** The words of the button that makes the set. */
  readonly make: string;
  readonly onDone: () => void;
  /** New codes are on the screen now, or not any more. */
  readonly onShown?: (shown: boolean) => void;
}

export function RecoveryCodes({ initial = null, intro, make, onDone, onShown }: Props): ReactNode {
  const app = useApp();
  const { client } = app;
  const [codes, setCodes] = useState<readonly string[] | null>(initial);
  const [made] = useState(() =>
    exactTime(Date.now(), { nowMs: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() }),
  );
  const [askPassword, setAskPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const shown = codes !== null;
  const tell = useRef(onShown);
  tell.current = onShown;
  const asked = shown && initial === null;
  useEffect(() => {
    tell.current?.(shown);
  }, [shown]);
  useEffect(() => {
    // After the button that asked for them, the keyboard and a screen reader go on at the codes.
    if (asked) list.current?.focus();
  }, [asked]);
  useEffect(() => {
    if (askPassword) password.current?.focus();
  }, [askPassword]);

  const run = (work: () => Promise<void>) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem(null);
    void work().finally(() => setBusy(false));
  };

  if (codes === null) {
    return (
      <form
        className="grid gap-4"
        noValidate
        onSubmit={(e) => {
          const typed = String(new FormData(e.currentTarget).get("password") ?? "");
          run(async () => {
            if (askPassword && typed === "") return setProblem(CODES.password.empty);
            const answer = await client.newRecoveryCodes(askPassword ? typed : null);
            if (answer.kind === "made") return setCodes(answer.codes);
            if (answer.kind === "no-answer") return setProblem(CODES.notMade);
            // The password was given a while ago: the same button goes on once it is typed.
            if (answer.reason === "reauth-needed") return setAskPassword(true);
            setProblem(SIGN_IN.refused[answer.reason] ?? SIGN_IN.noAnswer);
          })(e);
        }}
      >
        {intro.map((line) => (
          <p key={line} className="measure text-muted-foreground">
            {line}
          </p>
        ))}
        {askPassword ? (
          <Field
            ref={password}
            label={CODES.password.label}
            name="password"
            type="password"
            autoComplete="current-password"
            help={CODES.password.needed}
            problem={problem}
            required
          />
        ) : problem === null ? null : (
          <p role="alert" className="measure flex gap-2 text-stopped">
            <Icon name="triangle-alert" />
            <span>{problem}</span>
          </p>
        )}
        <div>
          <Button
            type="submit"
            variant="primary"
            className="max-sm:w-full"
            off={busy ? BUSY : null}
          >
            {make}
          </Button>
        </div>
      </form>
    );
  }

  const address = app.snapshot.facts?.settings.address ?? null;
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        const typed = String(new FormData(e.currentTarget).get("code") ?? "").trim();
        run(async () => {
          if (typed === "") return setProblem(CODES.typeBack.empty);
          const answer = await client.confirmRecoveryCodes(typed);
          if (answer.kind === "done") return onDone();
          setProblem(
            answer.kind === "no-answer"
              ? CODES.typeBack.noAnswer
              : answer.reason === "wrong-code"
                ? CODES.typeBack.wrong
                : (SIGN_IN.refused[answer.reason] ?? CODES.typeBack.noAnswer),
          );
        })(e);
      }}
    >
      <p className="measure text-muted-foreground">{CODES.lead}</p>
      <p className="measure text-muted-foreground">{CODES.where}</p>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset is for fields, and these are words to read */}
      <div
        ref={list}
        role="group"
        aria-label={CODES.list}
        tabIndex={-1}
        data-print=""
        data-codes=""
        className="grid gap-2 rounded-md border border-border bg-muted p-4 outline-none"
      >
        <p className="text-sm text-muted-foreground">{CODES.made(made)}</p>
        <ol className="grid gap-x-8 gap-y-1 sm:grid-cols-2">
          {codes.map((code) => (
            <li key={code}>
              <code className="font-mono text-base tracking-wide select-all">{code}</code>
            </li>
          ))}
        </ol>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void copyText(app, codes.join("\n"), CODES.copied)}>Copy</Button>
        <Button onClick={() => download(CODES.file, codesFile(codes, made, address))}>
          Download
        </Button>
        <Button onClick={() => window.print()}>Print</Button>
      </div>
      <Field
        label={CODES.typeBack.label}
        name="code"
        help={CODES.typeBack.help}
        problem={problem}
        code
        required
        autoComplete="off"
      />
      <div>
        <Button type="submit" variant="primary" className="max-sm:w-full" off={busy ? BUSY : null}>
          {CODES.done}
        </Button>
      </div>
    </form>
  );
}
