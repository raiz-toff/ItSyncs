/**
 * Passkeys on the page: the button on the sign-in page, the list under Settings, adding one,
 * renaming and removing one, and a new password for an owner who forgot theirs and has a passkey.
 * Answers (constitution X): What do I do? What went wrong? Is my data safe?
 */
import { exactTime } from "@obsidockd/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import type { Answer, PasskeyOptions } from "../data/client.js";
import type { PasskeyFacts, PasskeysFacts } from "../data/facts.js";
import {
  autofillOffered,
  browserProblem,
  type Ceremony,
  deviceName,
  findPasskey,
  makePasskey,
  stopPasskeys,
} from "../lib/passkeys.js";
import { longEnough } from "../lib/passwords.js";
import { ACCOUNT, AUTHENTICATOR, FIRST, PASSKEYS, SIGN_IN } from "../words.js";
import { ProofForm } from "./authenticator.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Field } from "./ui/field.js";
import { Icon } from "./ui/icon.js";
import { Sheet } from "./ui/overlay.js";

const BUSY = "The answer is on its way.";
const NAME_MAX = 60;
/** A question of the server lasts 5 minutes. One that is older than this is asked anew. */
const RENEW_MS = 4 * 60 * 1000;

type Refused = Exclude<Answer, { kind: "done" }>;

/** What is said about something that is no fault: nothing was chosen, or the browser is asking. */
interface Said {
  readonly tone: "quiet" | "problem";
  readonly words: string;
}

function Saying({ said }: { readonly said: Said | null }): ReactNode {
  if (said === null) return null;
  return said.tone === "problem" ? (
    <p role="alert" data-passkey-said="problem" className="measure flex gap-2 text-stopped">
      <Icon name="triangle-alert" />
      <span>{said.words}</span>
    </p>
  ) : (
    <p role="status" data-passkey-said="quiet" className="measure flex gap-2 text-muted-foreground">
      <Icon name="info" />
      <span>{said.words}</span>
    </p>
  );
}

const refusalWords = (answer: Refused): string =>
  answer.kind === "no-answer"
    ? PASSKEYS.noAnswer
    : (PASSKEYS.refused[answer.reason] ?? PASSKEYS.noAnswer);

/**
 * Why no passkey can be added or used on this page, in one sentence, or null when one can. The
 * browser is asked first: what it can't do, no server changes.
 */
export function passkeyReason(passkeys: PasskeysFacts): string | null {
  const browser = browserProblem();
  if (browser !== null) return PASSKEYS.unavailable[browser];
  if (passkeys.here) return null;
  return passkeys.address === null
    ? PASSKEYS.unavailable.noAddress
    : PASSKEYS.unavailable.elsewhere(passkeys.address);
}

// Signing in.

/**
 * "Sign in with a passkey", below the password. Where the browser can, it also offers the passkeys
 * it knows in the list under the password field, and choosing one there signs in as well. Where a
 * passkey can't work, there is one sentence that says why in place of the button.
 */
export function PasskeySignIn(): ReactNode {
  const { client, snapshot } = useApp();
  const [said, setSaid] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * Counts up to offer the passkeys below the password field anew. Only a press of the button does
   * that: a passkey from that list that the server refused is not offered again by itself, so
   * nothing that answers without a person can send one wrong answer after another.
   */
  const [round, setRound] = useState(0);
  /** The server's question that waits for a passkey, and when it was asked. */
  const asked = useRef<{ readonly options: PasskeyOptions; readonly at: number } | null>(null);
  /** The browser's own window is open: nothing else asks meanwhile. */
  const pressed = useRef(false);
  const here = snapshot.passkeysHere;
  const problem = browserProblem();
  const usable = here === true && problem === null;

  const send = async (passkey: unknown): Promise<void> => {
    const answer = await client.signInWithPasskey(passkey);
    if (answer.kind === "done") return;
    const words =
      answer.kind === "no-answer"
        ? SIGN_IN.noAnswer
        : answer.reason === "wrong-passkey"
          ? SIGN_IN.passkey.wrong
          : answer.reason === "passkey-expired"
            ? SIGN_IN.passkey.expired
            : (SIGN_IN.refused[answer.reason] ?? SIGN_IN.noAnswer);
    setSaid({ tone: "problem", words });
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` asks anew after an answer was used
  useEffect(() => {
    if (!usable) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offer = async (): Promise<void> => {
      if (!(await autofillOffered()) || over || pressed.current) return;
      const answer = await client.askPasskey();
      if (over || pressed.current || answer.kind !== "asked") return;
      asked.current = { options: answer.options, at: Date.now() };
      // Before the question ends, another takes its place, so a page left open goes on working.
      timer = setTimeout(() => void offer(), RENEW_MS);
      const made = await findPasskey(answer.options, true);
      if (over || made.kind !== "done") return;
      clearTimeout(timer);
      asked.current = null;
      setSaid(null);
      await sendRef.current(made.passkey);
    };
    void offer();
    return () => {
      over = true;
      clearTimeout(timer);
      stopPasskeys();
    };
  }, [usable, client, round]);

  if (here === undefined) return null;
  if (!usable) {
    return (
      <p data-passkey-off="" className="measure text-sm text-muted-foreground">
        {problem === null ? PASSKEYS.unavailable.signIn : PASSKEYS.unavailable[problem]}
      </p>
    );
  }

  const press = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    pressed.current = true;
    setSaid({ tone: "quiet", words: SIGN_IN.passkey.waiting });
    try {
      // The question that waits is used when it is young enough: then nothing stands between this
      // press and the browser's window.
      let ready = asked.current;
      asked.current = null;
      if (ready === null || Date.now() - ready.at > RENEW_MS) {
        const answer = await client.askPasskey();
        if (answer.kind !== "asked") {
          const words =
            answer.kind === "no-answer"
              ? SIGN_IN.noAnswer
              : (SIGN_IN.refused[answer.reason] ?? SIGN_IN.noAnswer);
          return setSaid({ tone: "problem", words });
        }
        ready = { options: answer.options, at: Date.now() };
      }
      const made = await findPasskey(ready.options);
      if (made.kind === "done") return await send(made.passkey);
      if (made.kind === "cancelled") {
        return setSaid({ tone: "quiet", words: SIGN_IN.passkey.cancelled });
      }
      if (made.kind === "replaced") return setSaid(null);
      const words = made.kind === "address" ? SIGN_IN.passkey.address : SIGN_IN.passkey.failed;
      setSaid({ tone: "problem", words });
    } finally {
      pressed.current = false;
      setBusy(false);
      setRound((n) => n + 1);
    }
  };

  return (
    <div className="grid gap-4">
      <div aria-hidden="true" className="flex items-center gap-3 text-sm text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        {SIGN_IN.passkey.or}
        <span className="h-px flex-1 bg-border" />
      </div>
      <Button className="w-full" onClick={() => void press()} off={busy ? BUSY : null}>
        {SIGN_IN.passkey.button}
      </Button>
      <Saying said={said} />
    </div>
  );
}

// Adding one.

interface AddProps {
  readonly onDone: () => void;
  /** A way out before anything is added: "Skip for now" in the first start. */
  readonly cancel?: { readonly words: string; readonly run: () => void };
}

function nameProblem(name: string): string | null {
  if (name === "") return PASSKEYS.add.nameEmpty;
  return name.length > NAME_MAX ? PASSKEYS.add.nameLong : null;
}

/**
 * Adds a passkey: the server is asked what the browser needs, with whatever proof it wants first,
 * then the owner names the passkey, and the browser makes it. Nothing is added until the server has
 * checked what the browser made.
 */
export function PasskeyAdd({ onDone, cancel }: AddProps): ReactNode {
  const app = useApp();
  const { client } = app;
  const account = app.snapshot.facts?.account ?? null;
  const [needSecond] = useState(
    account?.authenticator?.on === true && account.authenticator.proved !== true,
  );
  const [options, setOptions] = useState<PasskeyOptions | null>(null);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  /** The server's question was answered or ended: another one is needed to go on. */
  const [stale, setStale] = useState(false);
  const [nameWrong, setNameWrong] = useState<string | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const [first] = useState(
    () =>
      deviceName(typeof navigator === "undefined" ? "" : navigator.userAgent) ??
      PASSKEYS.add.fallbackName,
  );
  const form = useRef<HTMLFormElement>(null);
  const finish = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (options !== null) form.current?.querySelector<HTMLInputElement>("[name=name]")?.select();
  }, [options]);
  useEffect(() => {
    if (done) finish.current?.focus();
  }, [done]);

  if (done) {
    return (
      <div ref={finish} tabIndex={-1} className="grid gap-4 outline-none">
        <p className="measure flex gap-2 font-medium">
          <Icon name="circle-check" className="text-good" />
          <span>{PASSKEYS.add.done}</span>
        </p>
        <p className="measure text-muted-foreground">{PASSKEYS.add.doneKeep}</p>
        <div>
          <Button variant="primary" className="max-sm:w-full" onClick={onDone}>
            {PASSKEYS.add.finish}
          </Button>
        </div>
      </div>
    );
  }

  if (options === null) {
    return (
      <ProofForm
        key={round}
        act={AUTHENTICATOR.proof.act}
        needSecond={needSecond}
        auto
        cancel={cancel}
        loading={PASSKEYS.add.loading}
        refused={{
          ...PASSKEYS.refused,
          "too-many-passkeys": PASSKEYS.add.full(account?.passkeys?.most ?? 20),
        }}
        run={async (proof) => {
          const answer = await client.setUpPasskey(proof);
          if (answer.kind !== "asked") return answer;
          setOptions(answer.options);
          return null;
        }}
      >
        <p className="measure text-muted-foreground">{PASSKEYS.about}</p>
      </ProofForm>
    );
  }

  const again = (): void => {
    setOptions(null);
    setStale(false);
    setSaid(null);
    setRound(round + 1);
  };
  const told = (result: Ceremony): Said => {
    if (result.kind === "cancelled") return { tone: "quiet", words: PASSKEYS.add.cancelled };
    const words =
      result.kind === "exists"
        ? PASSKEYS.add.exists
        : result.kind === "address"
          ? PASSKEYS.add.address
          : PASSKEYS.add.failed;
    return { tone: "problem", words };
  };
  const submit = async (): Promise<void> => {
    if (busy || form.current === null) return;
    const name = String(new FormData(form.current).get("name") ?? "").trim();
    const wrong = nameProblem(name);
    setNameWrong(wrong);
    if (wrong !== null) return;
    setBusy(true);
    setSaid({ tone: "quiet", words: PASSKEYS.add.waiting });
    try {
      const made = await makePasskey(options);
      if (made.kind === "replaced") return setSaid(null);
      if (made.kind !== "done") return setSaid(told(made));
      const answer = await client.addPasskey(made.passkey, name);
      if (answer.kind === "done") return setDone(true);
      // Whatever the server said, its question is used up.
      setStale(true);
      if (answer.kind === "no-answer") {
        return setSaid({ tone: "problem", words: PASSKEYS.add.notKnown });
      }
      // The password was given too long ago by now: the same form asks for it, and goes on.
      if (["reauth-needed", "authenticator-needed"].includes(answer.reason)) return again();
      const words =
        answer.reason === "no-setup"
          ? PASSKEYS.add.expired
          : answer.reason === "too-many-passkeys"
            ? PASSKEYS.add.full(account?.passkeys?.most ?? 20)
            : refusalWords(answer);
      setSaid({ tone: "problem", words });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      ref={form}
      className="grid gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p className="measure text-muted-foreground">{PASSKEYS.add.lead}</p>
      <Field
        label={PASSKEYS.add.nameLabel}
        name="name"
        defaultValue={first}
        help={PASSKEYS.add.nameHelp}
        problem={nameWrong}
        maxLength={NAME_MAX}
        autoComplete="off"
        required
      />
      <Saying said={said} />
      <div className="flex flex-wrap gap-2">
        {stale ? (
          <Button variant="primary" className="max-sm:w-full" onClick={again}>
            {PASSKEYS.add.again}
          </Button>
        ) : (
          <Button
            type="submit"
            variant="primary"
            className="max-sm:w-full"
            off={busy ? PASSKEYS.add.waiting : null}
          >
            {PASSKEYS.add.act}
          </Button>
        )}
        {cancel === undefined ? null : (
          <Button className="max-sm:w-full" onClick={cancel.run}>
            {cancel.words}
          </Button>
        )}
      </div>
    </form>
  );
}

/** The step of the first start: add a passkey now, or go on without one. */
export function PasskeyFirst({ onNext }: { readonly onNext: () => void }): ReactNode {
  const { account } = useFacts();
  const [adding, setAdding] = useState(false);
  const passkeys = account?.passkeys ?? null;
  const reason = passkeys === null ? null : passkeyReason(passkeys);
  const skip = { words: PASSKEYS.first.skip, run: onNext };
  if (adding) return <PasskeyAdd cancel={skip} onDone={onNext} />;
  return (
    <>
      <p className="measure text-muted-foreground">{PASSKEYS.about}</p>
      {reason === null ? (
        <>
          <p className="measure text-muted-foreground">{PASSKEYS.first.optional}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" className="max-sm:w-full" onClick={() => setAdding(true)}>
              {PASSKEYS.first.act}
            </Button>
            <Button className="max-sm:w-full" onClick={onNext}>
              {PASSKEYS.first.skip}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p data-passkey-off="" className="measure flex gap-2">
            <Icon name="info" className="text-muted-foreground" />
            <span>{reason}</span>
          </p>
          <p className="measure text-muted-foreground">{PASSKEYS.first.later}</p>
          <div>
            <Button variant="primary" className="max-sm:w-full" onClick={onNext}>
              {PASSKEYS.first.next}
            </Button>
          </div>
        </>
      )}
    </>
  );
}

// The list under Settings.

function Rename({
  passkey,
  onClose,
}: {
  readonly passkey: PasskeyFacts;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      className="grid gap-4 p-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const name = String(new FormData(e.currentTarget).get("name") ?? "").trim();
        const wrong = nameProblem(name);
        setProblem(wrong);
        if (wrong !== null) return;
        if (name === passkey.name) return onClose();
        setBusy(true);
        void app.client
          .renamePasskey(passkey.id, name)
          .then((answer) => {
            if (answer.kind === "done") {
              app.say(PASSKEYS.rename.done(name));
              return onClose();
            }
            setProblem(
              answer.kind === "no-answer" ? PASSKEYS.rename.notKnown : refusalWords(answer),
            );
          })
          .finally(() => setBusy(false));
      }}
    >
      <Field
        label={PASSKEYS.add.nameLabel}
        name="name"
        defaultValue={passkey.name}
        help={PASSKEYS.add.nameHelp}
        problem={problem}
        maxLength={NAME_MAX}
        autoComplete="off"
        required
      />
      <div>
        <Button type="submit" variant="primary" className="max-sm:w-full" off={busy ? BUSY : null}>
          {PASSKEYS.rename.act}
        </Button>
      </div>
    </form>
  );
}

function Remove({
  passkey,
  last,
  onDone,
  onCancel,
}: {
  readonly passkey: PasskeyFacts;
  readonly last: boolean;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const app = useApp();
  const [needSecond] = useState(() => {
    const on = app.snapshot.facts?.account?.authenticator;
    return on?.on === true && on.proved !== true;
  });
  return (
    <ProofForm
      act={PASSKEYS.remove.act}
      variant="destructive"
      needSecond={needSecond}
      cancel={{ words: "Cancel", run: onCancel }}
      noAnswer={PASSKEYS.remove.notKnown}
      refused={PASSKEYS.refused}
      run={async (proof) => {
        const answer = await app.client.removePasskey(passkey.id, proof);
        if (answer.kind !== "done") return answer;
        onDone();
        return null;
      }}
    >
      <p className="measure">{PASSKEYS.remove.lead(passkey.name)}</p>
      {last ? <p className="measure text-muted-foreground">{PASSKEYS.remove.last}</p> : null}
      <p className="measure text-sm text-muted-foreground">{PASSKEYS.remove.device}</p>
    </ProofForm>
  );
}

/**
 * A new password without the old one. The passkey is the proof: when it was shown a moment ago the
 * server asks nothing, and otherwise the browser asks for it as the form is sent.
 */
function NewPassword({ onClose }: { readonly onClose: () => void }): ReactNode {
  const app = useApp();
  const { client } = app;
  const [proved] = useState(app.snapshot.facts?.account?.passkeys?.proved === true);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const [problem, setProblem] = useState<{
    readonly at: "password" | "again";
    readonly words: string;
  } | null>(null);
  /** The server's question, asked beforehand, so the browser's window opens at the press. */
  const asked = useRef<PasskeyOptions | null>(null);
  const ask = async (): Promise<PasskeyOptions | Refused> => {
    const answer = await client.askPasskey();
    return answer.kind === "asked" ? answer.options : answer;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once, as the form comes up
  useEffect(() => {
    if (proved) return;
    void ask().then((answer) => {
      if (!("kind" in answer)) asked.current = answer;
    });
  }, []);

  /** Shows the passkey to the server. Null: it was taken. */
  const prove = async (): Promise<Said | null> => {
    const ready = asked.current ?? (await ask());
    asked.current = null;
    if ("kind" in ready) return { tone: "problem", words: refusalWords(ready as Refused) };
    const made = await findPasskey(ready as PasskeyOptions);
    if (made.kind === "cancelled") return { tone: "quiet", words: PASSKEYS.password.cancelled };
    if (made.kind !== "done") return { tone: "problem", words: PASSKEYS.password.failed };
    const answer = await client.proveWithPasskey(made.passkey);
    if (answer.kind === "done") return null;
    if (answer.kind === "refused" && answer.reason === "wrong-passkey") {
      return { tone: "problem", words: PASSKEYS.password.wrong };
    }
    return { tone: "problem", words: refusalWords(answer) };
  };

  const submit = async (password: string): Promise<void> => {
    setBusy(true);
    setSaid(null);
    try {
      let answer: Answer = proved
        ? await client.setPasswordByPasskey(password)
        : { kind: "refused", reason: "passkey-needed" };
      if (answer.kind === "refused" && answer.reason === "passkey-needed") {
        const refusal = await prove();
        if (refusal !== null) {
          // For the next press the question is there already.
          void ask().then((next) => {
            if (!("kind" in next)) asked.current = next;
          });
          return setSaid(refusal);
        }
        answer = await client.setPasswordByPasskey(password);
      }
      if (answer.kind === "done") {
        app.say(ACCOUNT.reset);
        return onClose();
      }
      if (answer.kind === "refused" && answer.reason.startsWith("password-")) {
        return setProblem({ at: "password", words: refusalWords(answer) });
      }
      const words = answer.kind === "no-answer" ? ACCOUNT.notKnown : refusalWords(answer);
      setSaid({ tone: "problem", words });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="grid gap-4 p-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const password = String(data.get("password") ?? "");
        if (!longEnough(password)) {
          return setProblem({ at: "password", words: FIRST.password.short });
        }
        if (password !== String(data.get("again") ?? "")) {
          return setProblem({ at: "again", words: FIRST.password.different });
        }
        setProblem(null);
        void submit(password);
      }}
    >
      <p className="measure text-muted-foreground">
        {proved ? PASSKEYS.password.leadProved : PASSKEYS.password.lead}
      </p>
      <Field
        label="New password"
        name="password"
        type="password"
        autoComplete="new-password"
        help={FIRST.password.short}
        problem={problem?.at === "password" ? problem.words : null}
        required
      />
      <Field
        label="The new password again"
        name="again"
        type="password"
        autoComplete="new-password"
        problem={problem?.at === "again" ? problem.words : null}
        required
      />
      <p className="measure text-sm text-muted-foreground">{PASSKEYS.password.safe}</p>
      <Saying said={said} />
      <div>
        <Button type="submit" variant="primary" className="max-sm:w-full" off={busy ? BUSY : null}>
          {PASSKEYS.password.act}
        </Button>
      </div>
    </form>
  );
}

function where(passkey: PasskeyFacts): string {
  if (passkey.synced) return PASSKEYS.row.synced;
  return passkey.securityKey ? PASSKEYS.row.key : PASSKEYS.row.device;
}

type Doing =
  | { readonly kind: "add" | "password" }
  | { readonly kind: "rename" | "remove"; readonly passkey: PasskeyFacts };

/** The passkeys under Settings, "Sign-in". Not shown where the server tells nothing about them. */
export function Passkeys(): ReactNode {
  const app = useApp();
  const { account, server } = useFacts();
  const [doing, setDoing] = useState<Doing | null>(null);
  const passkeys = account?.passkeys ?? null;
  if (passkeys === null) return null;
  const reason = passkeyReason(passkeys);
  const { list } = passkeys;
  const full = list.length >= passkeys.most;
  const close = (): void => setDoing(null);
  const when = (ms: number | null): string => (ms === null ? "" : exactTime(ms, server.clock));
  const chosen = doing !== null && "passkey" in doing ? doing.passkey : null;
  // A passkey of this address can stand in for a forgotten password, here and now.
  const canProve = reason === null && list.some((passkey) => passkey.here);
  return (
    <>
      <div data-passkeys="" className="grid gap-2 border-t border-border pt-3">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          <span>{PASSKEYS.name}</span>
          {list.length === 0 ? (
            <Badge tone="quiet" icon="circle-pause" word="None" />
          ) : (
            <Badge tone="good" icon="circle-check" word={PASSKEYS.count(list.length)} />
          )}
        </p>
        <p className="measure text-sm text-muted-foreground">{PASSKEYS.about}</p>
        {reason === null && passkeys.address !== null ? (
          <p data-passkey-address="" className="measure text-sm text-muted-foreground">
            {PASSKEYS.address(passkeys.address)}
          </p>
        ) : null}
        {list.length === 0 ? null : (
          <ul className="rows rounded-md border border-border">
            {list.map((passkey) => (
              <li
                key={passkey.id}
                data-passkey={passkey.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2"
              >
                <div className="grid min-w-0 gap-0.5">
                  <span className="font-medium break-words">{passkey.name}</span>
                  <span className="measure text-sm text-muted-foreground">
                    {passkey.addedAt === null
                      ? null
                      : `${PASSKEYS.row.added(when(passkey.addedAt))} `}
                    {passkey.lastUsedAt === null
                      ? PASSKEYS.row.unused
                      : PASSKEYS.row.used(when(passkey.lastUsedAt))}
                  </span>
                  <span className="measure text-sm text-muted-foreground">{where(passkey)}</span>
                  {passkey.here || passkeys.address === null ? null : (
                    <span className="measure flex gap-2 text-sm text-attention">
                      <Icon name="triangle-alert" size="small" />
                      <span>{PASSKEYS.row.elsewhere(passkey.address)}</span>
                    </span>
                  )}
                </div>
                <div className="flex flex-none gap-1">
                  <Button
                    variant="quiet"
                    aria-label={`${PASSKEYS.row.rename} ${passkey.name}`}
                    onClick={() => setDoing({ kind: "rename", passkey })}
                  >
                    {PASSKEYS.row.rename}
                  </Button>
                  <Button
                    variant="quiet"
                    aria-label={`${PASSKEYS.row.remove} ${passkey.name}`}
                    onClick={() => setDoing({ kind: "remove", passkey })}
                  >
                    {PASSKEYS.row.remove}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {reason === null ? null : (
          <p data-passkey-off="" className="measure flex gap-2 text-sm">
            <Icon name="info" size="small" className="text-muted-foreground" />
            <span>{reason}</span>
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => setDoing({ kind: "add" })}
            off={reason ?? (full ? PASSKEYS.add.full(passkeys.most) : null)}
          >
            {PASSKEYS.add.button}
          </Button>
          {canProve ? (
            <Button onClick={() => setDoing({ kind: "password" })}>
              {PASSKEYS.password.button}
            </Button>
          ) : null}
        </div>
        {canProve ? (
          <p className="measure text-sm text-muted-foreground">{PASSKEYS.password.about}</p>
        ) : null}
      </div>
      <Sheet open={doing?.kind === "add"} onClose={close} title={PASSKEYS.add.title} side="centre">
        <div className="p-4">
          <PasskeyAdd onDone={close} />
        </div>
      </Sheet>
      <Sheet
        open={doing?.kind === "rename"}
        onClose={close}
        title={PASSKEYS.rename.title}
        side="centre"
      >
        {chosen === null ? null : <Rename passkey={chosen} onClose={close} />}
      </Sheet>
      <Sheet
        open={doing?.kind === "remove"}
        onClose={close}
        title={PASSKEYS.remove.title}
        side="centre"
      >
        {chosen === null ? null : (
          <div className="p-4">
            <Remove
              passkey={chosen}
              last={list.length === 1}
              onCancel={close}
              onDone={() => {
                app.say(PASSKEYS.remove.done(chosen.name));
                close();
              }}
            />
          </div>
        )}
      </Sheet>
      <Sheet
        open={doing?.kind === "password"}
        onClose={close}
        title={PASSKEYS.password.title}
        side="centre"
      >
        <NewPassword onClose={close} />
      </Sheet>
    </>
  );
}
