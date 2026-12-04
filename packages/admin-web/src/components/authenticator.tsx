/**
 * The authenticator app on the page: the field for its 6-digit code, the proofs the server may ask
 * for before the app is changed, setting an app up, and turning it off. Settings, the first start
 * and the screen after a sign-in without the app all use these.
 * Answers (constitution X): What do I do? What went wrong?
 */
import { exactTime } from "@obsidockd/ui";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { copyText, useApp } from "../app-state.js";
import type {
  Answer,
  ChangeProof,
  SecondProof,
  AuthenticatorSetup as SetupFacts,
} from "../data/client.js";
import { cn } from "../lib/cn.js";
import { Qr } from "../screens/add-device.js";
import { AUTHENTICATOR } from "../words.js";
import { Button } from "./ui/button.js";
import { Skeleton } from "./ui/feedback.js";
import { Field } from "./ui/field.js";
import { Icon } from "./ui/icon.js";

const BUSY = "The answer is on its way.";
const DIGITS = 6;

type Refused = Exclude<Answer, { kind: "done" }>;

/** The digits of what was typed or pasted, whatever stands between them. */
export const digitsOf = (typed: string): string => typed.replaceAll(/\D/g, "").slice(0, DIGITS);

/** A time with its seconds: two clocks that differ by less than a minute must not look the same. */
export function clockTime(ms: number): string {
  const clock = { nowMs: ms, offsetMinutes: -new Date(ms).getTimezoneOffset() };
  return `${exactTime(ms, clock)}:${`${new Date(ms).getSeconds()}`.padStart(2, "0")}`;
}

/** What to say when a code was not taken. `recovery`: it was a recovery code. */
export function codeProblem(answer: Refused, recovery = false): string {
  if (answer.kind === "no-answer") return AUTHENTICATOR.noAnswer;
  if (answer.reason === "other-time" && answer.serverTime !== undefined) {
    return AUTHENTICATOR.clock(clockTime(answer.serverTime), clockTime(Date.now()));
  }
  const reason = answer.reason === "other-time" ? "wrong-code" : answer.reason;
  const known = recovery && reason === "wrong-code" ? "wrong-recovery" : reason;
  return AUTHENTICATOR.refused[known] ?? AUTHENTICATOR.noAnswer;
}

interface SixDigitsProps
  extends Omit<ComponentProps<typeof Field>, "value" | "onChange" | "code" | "name"> {
  readonly value: string;
  readonly onValue: (digits: string) => void;
  /** The sixth digit is in: the form can go on without another key. */
  readonly onFull?: (digits: string) => void;
}

/**
 * One field for the six digits. They may be typed or pasted, with or without a space. A phone shows
 * its number keys, and a browser or a password manager that holds the code offers it.
 */
export function SixDigits({ value, onValue, onFull, ...rest }: SixDigitsProps): ReactNode {
  return (
    <Field
      {...rest}
      name="authenticator"
      value={value}
      code
      inputMode="numeric"
      pattern="[0-9 ]*"
      autoComplete="one-time-code"
      enterKeyHint="done"
      onChange={(e) => {
        const digits = digitsOf(e.target.value);
        onValue(digits);
        if (digits.length === DIGITS && value.length < DIGITS) onFull?.(digits);
      }}
    />
  );
}

function Alert({ words }: { readonly words: string }): ReactNode {
  return (
    <p role="alert" className="measure flex gap-2 text-stopped">
      <Icon name="triangle-alert" />
      <span>{words}</span>
    </p>
  );
}

type Place = "password" | "second" | "form";

interface ProofProps {
  /** Said above the fields. */
  readonly children?: ReactNode;
  readonly act: string;
  readonly variant?: "primary" | "destructive";
  /** A second proof is known to be needed, so its field is there from the start. */
  readonly needSecond: boolean;
  /** Asks the server at once when nothing is known to be needed: then there is nothing to press. */
  readonly auto?: boolean;
  /** Sends it. Null: it was done, and whoever asked goes on. */
  readonly run: (proof: ChangeProof) => Promise<Refused | null>;
  readonly cancel?: { readonly words: string; readonly run: () => void };
  /** What to say when nobody answered, where that leaves more open than "nothing was changed". */
  readonly noAnswer?: string;
  /** What is said while the server is asked, where it is no key for an app that is on its way. */
  readonly loading?: string;
  /** Words for refusals that the authenticator app does not know. */
  readonly refused?: Readonly<Record<string, string>>;
}

/**
 * What the server asks for before the authenticator app is changed: the password again when it was
 * given a while ago, and where an app is on, its code or a recovery code. Each field shows up only
 * when the server asks for it.
 */
export function ProofForm({
  children,
  act,
  variant = "primary",
  needSecond,
  auto = false,
  run,
  cancel,
  noAnswer,
  loading,
  refused,
}: ProofProps): ReactNode {
  const [askPassword, setAskPassword] = useState(false);
  const [askSecond, setAskSecond] = useState(needSecond);
  const [recovery, setRecovery] = useState(false);
  const [digits, setDigits] = useState("");
  const [busy, setBusy] = useState(auto && !needSecond);
  const [asked, setAsked] = useState(false);
  const [problem, setProblem] = useState<{ readonly at: Place; readonly words: string } | null>(
    null,
  );
  const form = useRef<HTMLFormElement>(null);
  const began = useRef(false);
  const of = (at: Place): string | null => (problem?.at === at ? problem.words : null);
  const apart = variant === "destructive";
  /** The field that gets the keyboard once it is on the page. */
  const [wanted, setWanted] = useState<{ readonly name: string } | null>(null);
  const focus = (name: string): void => setWanted({ name });
  useEffect(() => {
    if (wanted !== null) {
      form.current?.querySelector<HTMLElement>(`[name=${wanted.name}]`)?.focus();
    }
  }, [wanted]);

  const send = async (proof: ChangeProof): Promise<void> => {
    setBusy(true);
    setProblem(null);
    const answer = await run(proof);
    setBusy(false);
    setAsked(true);
    if (answer === null) return;
    if (answer.kind === "refused" && answer.reason === "reauth-needed") {
      setAskPassword(true);
      return focus("password");
    }
    // From here on the password was taken, if one was sent: the server looks at it first.
    const passwordTaken =
      answer.kind === "refused" &&
      ["authenticator-needed", "wrong-code", "other-time"].includes(answer.reason);
    if (passwordTaken) setAskPassword(false);
    if (answer.kind === "refused" && answer.reason === "authenticator-needed") {
      setAskSecond(true);
      return focus(recovery ? "recoveryCode" : "authenticator");
    }
    if (answer.kind === "refused" && answer.reason === "wrong-password") {
      setProblem({ at: "password", words: codeProblem(answer) });
      return focus("password");
    }
    setDigits("");
    if (passwordTaken) {
      setProblem({ at: "second", words: codeProblem(answer, recovery) });
      return focus(recovery ? "recoveryCode" : "authenticator");
    }
    const unknown = answer.kind === "no-answer" && noAnswer !== undefined;
    const own = answer.kind === "refused" ? refused?.[answer.reason] : undefined;
    setProblem({ at: "form", words: unknown ? noAnswer : (own ?? codeProblem(answer, recovery)) });
  };

  const submit = (code: string | null = null) => {
    if (busy || form.current === null) return;
    const data = new FormData(form.current);
    const password = String(data.get("password") ?? "");
    if (askPassword && password === "") {
      return setProblem({ at: "password", words: AUTHENTICATOR.proof.password.empty });
    }
    let second: SecondProof | null = null;
    if (askSecond && recovery) {
      const typed = String(data.get("recoveryCode") ?? "").trim();
      if (typed === "") {
        return setProblem({ at: "second", words: AUTHENTICATOR.proof.recovery.empty });
      }
      second = { kind: "recovery-code", code: typed };
    } else if (askSecond) {
      const typed = code ?? digits;
      if (typed.length < DIGITS) {
        return setProblem({ at: "second", words: AUTHENTICATOR.proof.code.empty });
      }
      second = { kind: "authenticator", code: typed };
    }
    void send({ password: askPassword ? password : null, second });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once, as the form comes up
  useEffect(() => {
    if (!auto || needSecond || began.current) return;
    began.current = true;
    void send({ password: null, second: null });
  }, []);

  const fields = askPassword || askSecond;
  if (auto && !fields && (busy || !asked)) {
    return (
      <div role="status" className="grid gap-2">
        <span className="sr-only">{loading ?? AUTHENTICATOR.setup.loading}</span>
        <Skeleton className="h-[20px] w-[72%]" />
        {loading === undefined ? (
          <Skeleton className="size-[176px]" />
        ) : (
          <Skeleton className="h-[44px] w-[48%]" />
        )}
      </div>
    );
  }
  return (
    <form
      ref={form}
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {children}
      {fields ? <p className="measure text-muted-foreground">{AUTHENTICATOR.proof.lead}</p> : null}
      {askPassword ? (
        <Field
          label={AUTHENTICATOR.proof.password.label}
          name="password"
          type="password"
          autoComplete="current-password"
          help={AUTHENTICATOR.proof.password.needed}
          problem={of("password")}
          required
        />
      ) : null}
      {askSecond && !recovery ? (
        <SixDigits
          label={AUTHENTICATOR.proof.code.label}
          help={AUTHENTICATOR.proof.code.help}
          problem={of("second")}
          value={digits}
          onValue={setDigits}
          onFull={askPassword ? undefined : (code) => submit(code)}
          required
        />
      ) : null}
      {askSecond && recovery ? (
        <Field
          label={AUTHENTICATOR.proof.recovery.label}
          name="recoveryCode"
          help={AUTHENTICATOR.proof.recovery.help}
          problem={of("second")}
          code
          required
          autoComplete="off"
        />
      ) : null}
      {askSecond ? (
        <div>
          <Button
            variant="quiet"
            onClick={() => {
              setRecovery(!recovery);
              setProblem(null);
              focus(recovery ? "authenticator" : "recoveryCode");
            }}
          >
            {recovery ? AUTHENTICATOR.proof.useApp : AUTHENTICATOR.proof.useRecovery}
          </Button>
        </div>
      ) : null}
      {of("form") === null ? null : <Alert words={of("form") ?? ""} />}
      {/* What takes something away stands apart from everything else that can be pressed. */}
      <div className={cn("flex flex-wrap items-center", apart ? "gap-8 pt-4" : "gap-2")}>
        <Button type="submit" variant={variant} className="max-sm:w-full" off={busy ? BUSY : null}>
          {fields || !auto ? act : AUTHENTICATOR.setup.tryAgain}
        </Button>
        {cancel === undefined ? null : (
          <Button className="max-sm:w-full" onClick={cancel.run}>
            {cancel.words}
          </Button>
        )}
      </div>
    </form>
  );
}

/** The key in groups of four, as a person reads and types it. */
export const groupedKey = (key: string): string => (key.match(/.{1,4}/g) ?? []).join(" ");

interface SetupProps {
  readonly onDone: () => void;
  /** A way out before anything is on: "Skip for now" in the first start, "Back" elsewhere. */
  readonly cancel?: { readonly words: string; readonly run: () => void };
  /** A key is on the screen now, or not any more. */
  readonly onShown?: (shown: boolean) => void;
}

/**
 * Sets an authenticator app up: the key as a QR code, as a link for an app on this device and as
 * text to type, and then the first code of the app, which turns it on. Until that code nothing
 * changes, and an app that is on keeps working.
 */
export function AuthenticatorSetup({ onDone, cancel, onShown }: SetupProps): ReactNode {
  const app = useApp();
  const { client } = app;
  const account = app.snapshot.facts?.account ?? null;
  // As it was when this began: turning it on must not turn this into "another app".
  const [replaces] = useState(account?.authenticator?.on === true);
  const [needSecond] = useState(replaces && account?.authenticator?.proved !== true);
  const [setup, setSetup] = useState<SetupFacts | null>(null);
  const [round, setRound] = useState(0);
  const [done, setDone] = useState(false);
  const [digits, setDigits] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  const [problem, setProblem] = useState<{
    readonly at: "password" | "code";
    readonly words: string;
  } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const finish = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const shown = setup !== null && !done;
  const tell = useRef(onShown);
  tell.current = onShown;
  useEffect(() => {
    tell.current?.(shown);
  }, [shown]);
  useEffect(() => {
    // The keyboard and a screen reader go on at what is new.
    if (shown) box.current?.focus();
  }, [shown]);
  useEffect(() => {
    if (done) finish.current?.focus();
  }, [done]);
  useEffect(() => {
    if (askPassword) form.current?.querySelector<HTMLElement>("[name=password]")?.focus();
  }, [askPassword]);
  const codesLeft = account?.codesLeft ?? null;

  if (done) {
    return (
      <div ref={finish} tabIndex={-1} className="grid gap-4 outline-none">
        <p className="measure flex gap-2 font-medium">
          <Icon name="circle-check" className="text-good" />
          <span>{replaces ? AUTHENTICATOR.setup.replaced : AUTHENTICATOR.setup.done}</span>
        </p>
        {codesLeft === null ? null : (
          <p className="measure text-muted-foreground">{AUTHENTICATOR.setup.keep(codesLeft)}</p>
        )}
        <p className="measure text-sm text-muted-foreground">{AUTHENTICATOR.setup.others}</p>
        <div>
          <Button variant="primary" className="max-sm:w-full" onClick={onDone}>
            {AUTHENTICATOR.setup.finish}
          </Button>
        </div>
      </div>
    );
  }

  if (setup === null) {
    return (
      <ProofForm
        key={round}
        act={AUTHENTICATOR.proof.act}
        needSecond={needSecond}
        auto
        cancel={cancel}
        run={async (proof) => {
          const answer = await client.setUpAuthenticator(proof);
          if (answer.kind !== "made") return answer;
          setSetup(answer.setup);
          return null;
        }}
      >
        <p className="measure text-muted-foreground">
          {replaces ? AUTHENTICATOR.setup.replaceLead : AUTHENTICATOR.aboutOff}
        </p>
      </ProofForm>
    );
  }

  const again = (): void => {
    setSetup(null);
    setExpired(false);
    setProblem(null);
    setDigits("");
    setRound(round + 1);
  };
  const submit = (code: string | null = null) => {
    if (busy || form.current === null) return;
    const typed = code ?? digits;
    const password = String(new FormData(form.current).get("password") ?? "");
    if (askPassword && password === "") {
      return setProblem({ at: "password", words: AUTHENTICATOR.proof.password.empty });
    }
    if (typed.length < DIGITS) {
      return setProblem({ at: "code", words: AUTHENTICATOR.setup.empty });
    }
    setBusy(true);
    setProblem(null);
    void client
      .turnOnAuthenticator(typed, askPassword ? password : null)
      .then((answer) => {
        if (answer.kind === "done") return setDone(true);
        if (answer.kind === "no-answer") {
          return setProblem({ at: "code", words: AUTHENTICATOR.setup.notKnown });
        }
        if (answer.reason === "reauth-needed") return setAskPassword(true);
        if (answer.reason === "no-setup") return setExpired(true);
        if (answer.reason === "wrong-password") {
          return setProblem({ at: "password", words: codeProblem(answer) });
        }
        // The server looked at the password first, so it was taken.
        if (["wrong-code", "other-time"].includes(answer.reason)) setAskPassword(false);
        setDigits("");
        setProblem({ at: "code", words: codeProblem(answer) });
      })
      .finally(() => setBusy(false));
  };

  return (
    <form
      ref={form}
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {codesLeft === 0 ? (
        <p className="measure flex gap-2 text-attention">
          <Icon name="triangle-alert" />
          <span>{AUTHENTICATOR.setup.noCodes}</span>
        </p>
      ) : null}
      <p className="measure text-muted-foreground">{AUTHENTICATOR.setup.apps}</p>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset is for fields, and this is a picture and words to read */}
      <div
        ref={box}
        role="group"
        aria-label={AUTHENTICATOR.setup.group}
        tabIndex={-1}
        className="grid gap-4 rounded-md border border-border bg-card p-4 outline-none sm:grid-cols-[auto_1fr] sm:items-start"
      >
        <div className="grid justify-items-center gap-2">
          <Qr link={setup.link} label={AUTHENTICATOR.setup.qr} />
        </div>
        <div className="grid min-w-0 gap-3 max-sm:order-first">
          <p className="measure font-medium">{AUTHENTICATOR.setup.scan}</p>
          <div className="grid gap-1">
            <p className="text-sm font-medium text-muted-foreground">
              {AUTHENTICATOR.setup.cantScan}
            </p>
            <div>
              <Button asChild className="max-sm:w-full">
                <a href={setup.link}>{AUTHENTICATOR.setup.open}</a>
              </Button>
            </div>
            <p className="measure text-sm text-muted-foreground">{AUTHENTICATOR.setup.openHelp}</p>
          </div>
          <div className="grid gap-1">
            <p className="text-sm font-medium text-muted-foreground">{AUTHENTICATOR.setup.key}</p>
            <div className="flex items-center gap-2 rounded-md border border-border bg-muted ps-3">
              <code
                translate="no"
                className="min-w-0 flex-1 py-2 font-mono text-sm tracking-wide break-words select-all"
              >
                {groupedKey(setup.key)}
              </code>
              <Button
                variant="icon"
                onClick={() => void copyText(app, setup.key, AUTHENTICATOR.setup.copied)}
                aria-label={AUTHENTICATOR.setup.copy}
              >
                <Icon name="files" />
              </Button>
            </div>
            <p className="measure text-sm text-muted-foreground">
              {AUTHENTICATOR.setup.keyHelp(setup.name)}
            </p>
          </div>
        </div>
      </div>
      {expired ? (
        <>
          <Alert words={AUTHENTICATOR.setup.expired} />
          <div>
            <Button variant="primary" className="max-sm:w-full" onClick={again}>
              {AUTHENTICATOR.setup.again}
            </Button>
          </div>
        </>
      ) : (
        <>
          {askPassword ? (
            <Field
              label={AUTHENTICATOR.proof.password.label}
              name="password"
              type="password"
              autoComplete="current-password"
              help={AUTHENTICATOR.proof.password.needed}
              problem={problem?.at === "password" ? problem.words : null}
              required
            />
          ) : null}
          <SixDigits
            label={AUTHENTICATOR.setup.codeLabel}
            help={AUTHENTICATOR.setup.codeHelp}
            problem={problem?.at === "code" ? problem.words : null}
            value={digits}
            onValue={setDigits}
            onFull={askPassword ? undefined : (code) => submit(code)}
            required
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="primary"
              className="max-sm:w-full"
              off={busy ? BUSY : null}
            >
              {AUTHENTICATOR.setup.act}
            </Button>
            {cancel === undefined ? null : (
              <Button className="max-sm:w-full" onClick={cancel.run}>
                {cancel.words}
              </Button>
            )}
          </div>
        </>
      )}
    </form>
  );
}

/** Turns the authenticator app off, with whatever proof the server still asks for. */
export function AuthenticatorOff({
  onDone,
  cancel,
}: {
  readonly onDone: () => void;
  readonly cancel?: { readonly words: string; readonly run: () => void };
}): ReactNode {
  const app = useApp();
  const [needSecond] = useState(app.snapshot.facts?.account?.authenticator?.proved !== true);
  return (
    <ProofForm
      act={AUTHENTICATOR.off.act}
      variant="destructive"
      needSecond={needSecond}
      cancel={cancel}
      noAnswer={AUTHENTICATOR.off.notKnown}
      run={async (proof) => {
        const answer = await app.client.turnOffAuthenticator(proof);
        if (answer.kind === "done") {
          onDone();
          return null;
        }
        return answer;
      }}
    >
      <p className="measure text-muted-foreground">{AUTHENTICATOR.off.lead}</p>
    </ProofForm>
  );
}
