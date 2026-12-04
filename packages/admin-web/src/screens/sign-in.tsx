/**
 * Signing in: the password, and where the authenticator app is on, its 6-digit code on a second
 * screen or a recovery code in its place. Or a passkey alone. And the two ways back in without the
 * password: a recovery code, or a code that a command on the server printed.
 * Answers (constitution X): What do I do? What went wrong?
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { copyText, useApp } from "../app-state.js";
import { codeProblem, SixDigits } from "../components/authenticator.js";
import { Logo } from "../components/logo.js";
import { PasskeySignIn } from "../components/passkeys.js";
import { Button } from "../components/ui/button.js";
import { Field } from "../components/ui/field.js";
import { Icon } from "../components/ui/icon.js";
import type { SecondProof } from "../data/client.js";
import { browserProblem } from "../lib/passkeys.js";
import { longEnough } from "../lib/passwords.js";
import { ACCOUNT, FIRST, FORGOT, SIGN_IN } from "../words.js";

/** `authenticator` and `lost` are the second step of a sign-in whose password was right. */
type Way = "password" | "authenticator" | "lost" | "recovery-code" | "server-code";
type Place = "code" | "app" | "password" | "again";

const BUSY = "The answer is on its way.";

/** A new password by a code: the one form of both ways back in. */
function NewPassword({
  way,
  onWay,
}: {
  readonly way: "recovery-code" | "server-code";
  readonly onWay: (way: Way) => void;
}): ReactNode {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  /** The server said that the authenticator app is on, so its code is asked for too. */
  const [needApp, setNeedApp] = useState(false);
  const [digits, setDigits] = useState("");
  const [problem, setProblem] = useState<{ readonly at: Place; readonly words: string } | null>(
    null,
  );
  const form = useRef<HTMLFormElement>(null);
  const of = (at: Place): string | null => (problem?.at === at ? problem.words : null);
  const server = way === "server-code";
  useEffect(() => {
    if (needApp) form.current?.querySelector<HTMLElement>("[name=authenticator]")?.focus();
  }, [needApp]);
  return (
    <form
      ref={form}
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const value = (name: string): string => String(data.get(name) ?? "");
        const [code, password] = [value("code").trim(), value("password")];
        if (code === "") {
          const words = server ? FORGOT.server.empty : FORGOT.code.empty;
          return setProblem({ at: "code", words });
        }
        if (needApp && digits.length < 6) {
          return setProblem({ at: "app", words: FORGOT.app.empty });
        }
        if (!longEnough(password)) {
          return setProblem({ at: "password", words: FIRST.password.short });
        }
        if (password !== value("again")) {
          return setProblem({ at: "again", words: FIRST.password.different });
        }
        setBusy(true);
        setProblem(null);
        const sent = server
          ? app.client.resetWithServerCode(code, password)
          : app.client.recover(code, password, needApp ? digits : null);
        void sent
          .then((answer) => {
            if (answer.kind === "done") return app.say(ACCOUNT.reset);
            if (answer.kind === "no-answer") {
              return setProblem({ at: "code", words: FORGOT.noAnswer });
            }
            if (answer.reason === "authenticator-needed") {
              setNeedApp(true);
              return setProblem({ at: "app", words: FORGOT.app.needed });
            }
            if (answer.reason === "other-time") {
              setDigits("");
              return setProblem({ at: "app", words: codeProblem(answer) });
            }
            if (answer.reason === "wrong-code" && needApp) {
              setDigits("");
              return setProblem({ at: "code", words: FORGOT.app.wrong });
            }
            const at = answer.reason.startsWith("password-") ? "password" : "code";
            setProblem({ at, words: FORGOT.refused[answer.reason] ?? FORGOT.noAnswer });
          })
          .finally(() => setBusy(false));
      }}
    >
      <p className="measure text-muted-foreground">{server ? FORGOT.server.lead : FORGOT.lead}</p>
      {server ? (
        <div className="grid gap-1">
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted ps-3">
            <code className="min-w-0 flex-1 py-2 font-mono text-sm">{FORGOT.server.command}</code>
            <Button
              variant="icon"
              onClick={() => void copyText(app, FORGOT.server.command)}
              aria-label="Copy the command"
            >
              <Icon name="files" />
            </Button>
          </div>
          <p className="measure text-sm text-muted-foreground">{FORGOT.server.other}</p>
        </div>
      ) : null}
      <Field
        label={server ? FORGOT.server.label : FORGOT.code.label}
        name="code"
        help={server ? FORGOT.server.help : FORGOT.code.help}
        problem={of("code")}
        code
        required
        autoComplete="off"
      />
      {needApp && !server ? (
        <SixDigits
          label={FORGOT.app.label}
          help={FORGOT.app.help}
          problem={of("app")}
          value={digits}
          onValue={setDigits}
          required
        />
      ) : null}
      <Field
        label="New password"
        name="password"
        type="password"
        autoComplete="new-password"
        help={FIRST.password.short}
        problem={of("password")}
        required
      />
      <Field
        label="The new password again"
        name="again"
        type="password"
        autoComplete="new-password"
        problem={of("again")}
        required
      />
      <p className="measure text-sm text-muted-foreground">
        {server ? FORGOT.server.next : FORGOT.safe} {server ? FORGOT.safe : null}
      </p>
      <Button type="submit" variant="primary" off={busy ? BUSY : null}>
        {FORGOT.act}
      </Button>
      <div className="flex flex-wrap justify-between gap-2 border-t border-border pt-2">
        <Button variant="quiet" onClick={() => onWay("password")}>
          {SIGN_IN.back}
        </Button>
        <Button variant="quiet" onClick={() => onWay(server ? "recovery-code" : "server-code")}>
          {server ? FORGOT.server.toCodes : needApp ? FORGOT.app.neither : FORGOT.toServer}
        </Button>
      </div>
    </form>
  );
}

/**
 * The second step: the password was right, and the authenticator app is on. The password is kept
 * for this step alone and goes to the server again with the code, so the server never holds a
 * sign-in that is half done.
 */
function SecondStep({
  way,
  password,
  onWay,
  onPassword,
}: {
  readonly way: "authenticator" | "lost";
  readonly password: string;
  readonly onWay: (way: Way) => void;
  /** Back to the password, with what is wrong with it. */
  readonly onPassword: (problem: string) => void;
}): ReactNode {
  const { client } = useApp();
  const [digits, setDigits] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const lost = way === "lost";
  const words = lost ? SIGN_IN.lost : SIGN_IN.code;
  useEffect(() => {
    // Whoever comes here types next. The field says what it is for.
    form.current?.querySelector<HTMLElement>("input")?.focus();
  }, []);

  const send = (second: SecondProof): void => {
    setBusy(true);
    setProblem(null);
    void client
      .signIn(password, second)
      .then((answer) => {
        if (answer.kind === "done") return;
        if (answer.kind === "refused" && answer.reason === "wrong-password") {
          return onPassword(SIGN_IN.code.passwordChanged);
        }
        setDigits("");
        if (answer.kind === "refused" && answer.reason === "wrong-code") {
          setProblem(words.wrong);
        } else if (answer.kind === "refused" && answer.reason === "other-time") {
          setProblem(codeProblem(answer));
        } else if (answer.kind === "refused") {
          setProblem(SIGN_IN.refused[answer.reason] ?? SIGN_IN.noAnswer);
        } else setProblem(SIGN_IN.noAnswer);
        form.current?.querySelector<HTMLElement>("input")?.focus();
      })
      .finally(() => setBusy(false));
  };
  const submit = (code: string | null = null) => {
    if (busy || form.current === null) return;
    if (lost) {
      const typed = String(new FormData(form.current).get("recoveryCode") ?? "").trim();
      if (typed === "") return setProblem(SIGN_IN.lost.empty);
      return send({ kind: "recovery-code", code: typed });
    }
    const typed = code ?? digits;
    if (typed.length < 6) return setProblem(SIGN_IN.code.empty);
    send({ kind: "authenticator", code: typed });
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
      <p className="measure text-muted-foreground">{words.lead}</p>
      {lost ? (
        <Field
          label={SIGN_IN.lost.label}
          name="recoveryCode"
          help={SIGN_IN.lost.help}
          problem={problem}
          code
          required
          autoComplete="off"
        />
      ) : (
        <SixDigits
          label={SIGN_IN.code.label}
          help={SIGN_IN.code.help}
          problem={problem}
          value={digits}
          onValue={setDigits}
          onFull={(code) => submit(code)}
          required
        />
      )}
      <Button type="submit" variant="primary" off={busy ? BUSY : null}>
        Sign in
      </Button>
      <div className="flex flex-wrap justify-between gap-2 border-t border-border pt-2">
        <Button variant="quiet" onClick={() => onWay("password")}>
          {SIGN_IN.back}
        </Button>
        {lost ? (
          <Button variant="quiet" onClick={() => onWay("authenticator")}>
            {SIGN_IN.lost.toApp}
          </Button>
        ) : (
          <Button variant="quiet" onClick={() => onWay("lost")}>
            {SIGN_IN.code.cant}
          </Button>
        )}
      </div>
      {lost ? (
        <div>
          <Button variant="quiet" onClick={() => onWay("server-code")}>
            {SIGN_IN.lost.none}
          </Button>
        </div>
      ) : null}
    </form>
  );
}

const TITLE: Readonly<Record<Way, string>> = {
  password: SIGN_IN.title,
  authenticator: SIGN_IN.code.title,
  lost: SIGN_IN.lost.title,
  "recovery-code": FORGOT.title,
  "server-code": FORGOT.server.title,
};

export function SignIn(): ReactNode {
  const { client, snapshot } = useApp();
  // Where a passkey can work, the browser offers the ones it knows below the password field too.
  const passkeys = snapshot.passkeysHere === true && browserProblem() === null;
  const [way, setWay] = useState<Way>("password");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The password that was right, for the second step alone. Gone with any way but the second. */
  const [kept, setKept] = useState<string | null>(null);
  const offered = client.offers("sign-in");
  const title = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  const go = (to: Way): void => {
    if (to !== "authenticator" && to !== "lost") setKept(null);
    if (to !== "password") setProblem(null);
    setWay(to);
  };
  useEffect(() => {
    if (first.current) first.current = false;
    // The second step puts the keyboard into its field.
    else if (way !== "authenticator" && way !== "lost") title.current?.focus();
  }, [way]);
  return (
    <main id="main" className="mx-auto grid max-w-[400px] gap-4 px-4 py-8">
      <Logo className="size-[40px]" joining />
      <h1 ref={title} tabIndex={-1} className="text-xl font-bold tracking-tight outline-none">
        {TITLE[way]}
      </h1>
      {(way === "authenticator" || way === "lost") && kept !== null ? (
        <SecondStep
          key={way}
          way={way}
          password={kept}
          onWay={go}
          onPassword={(words) => {
            go("password");
            setProblem(words);
          }}
        />
      ) : way === "recovery-code" || way === "server-code" ? (
        // Each way has fields of its own: nothing typed in one is ever left in the other.
        <NewPassword key={way} way={way} onWay={go} />
      ) : (
        <>
          <p className="measure text-muted-foreground">
            {offered ? "Nothing was changed while you were signed out." : SIGN_IN.notOffered}
          </p>
          {offered ? (
            <form
              className="grid gap-4"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                if (busy) return;
                const password = String(new FormData(e.currentTarget).get("password") ?? "");
                // Nothing typed is no guess: it is not sent, and uses up no try.
                if (password === "") return setProblem(SIGN_IN.empty);
                setBusy(true);
                setProblem(null);
                void client
                  .signIn(password)
                  .then((answer) => {
                    if (answer.kind === "no-answer") setProblem(SIGN_IN.noAnswer);
                    if (answer.kind !== "refused") return;
                    if (answer.reason === "authenticator-needed") {
                      setKept(password);
                      return setWay("authenticator");
                    }
                    setProblem(SIGN_IN.refused[answer.reason] ?? SIGN_IN.noAnswer);
                  })
                  .finally(() => setBusy(false));
              }}
            >
              <Field
                label="Password"
                name="password"
                type="password"
                autoComplete={passkeys ? "current-password webauthn" : "current-password"}
                required
                problem={problem}
              />
              <Button type="submit" variant="primary" off={busy ? BUSY : null}>
                Sign in
              </Button>
              <PasskeySignIn />
              <div>
                <Button variant="quiet" onClick={() => go("recovery-code")}>
                  {SIGN_IN.forgot}
                </Button>
              </div>
            </form>
          ) : null}
        </>
      )}
    </main>
  );
}
