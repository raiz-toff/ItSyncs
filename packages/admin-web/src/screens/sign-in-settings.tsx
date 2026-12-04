/** Answers (constitution X): Is my data safe? What do I do? */
import { exactTime } from "@obsidockd/ui";
import { type ReactNode, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { AuthenticatorOff, AuthenticatorSetup } from "../components/authenticator.js";
import { Panel, Section } from "../components/parts.js";
import { Passkeys } from "../components/passkeys.js";
import { RecoveryCodes } from "../components/recovery-codes.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Field } from "../components/ui/field.js";
import { Sheet } from "../components/ui/overlay.js";
import type { Answer } from "../data/client.js";
import { changeProblem, longEnough } from "../lib/passwords.js";
import { ACCOUNT, AUTHENTICATOR, CODES, FIRST } from "../words.js";

/** From this many codes down the owner is told to make new ones. */
const FEW_CODES = 3;

function ChangePassword({ onClose }: { readonly onClose: () => void }): ReactNode {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<{
    readonly field: "current" | "password" | "again";
    readonly words: string;
  } | null>(null);
  const of = (field: "current" | "password" | "again"): string | null =>
    problems?.field === field ? problems.words : null;
  return (
    <form
      className="grid gap-4 p-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        const value = (name: string): string => String(data.get(name) ?? "");
        const password = value("password");
        if (!longEnough(password)) {
          return setProblems({ field: "password", words: FIRST.password.short });
        }
        if (password !== value("again")) {
          return setProblems({ field: "again", words: FIRST.password.different });
        }
        setBusy(true);
        setProblems(null);
        void app.client
          .changePassword(value("current"), password)
          .then((answer) => {
            if (answer.kind === "done") {
              app.say(ACCOUNT.changed);
              onClose();
            } else setProblems(changeProblem(answer));
          })
          .finally(() => setBusy(false));
      }}
    >
      <p className="measure text-muted-foreground">{ACCOUNT.changeLead}</p>
      <Field
        label="Password now"
        name="current"
        type="password"
        autoComplete="current-password"
        problem={of("current")}
        required
      />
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
      <div>
        <Button type="submit" variant="primary" off={busy ? "The answer is on its way." : null}>
          Change the password
        </Button>
      </div>
    </form>
  );
}

/** How many codes are left, and a new set. Not shown where the server keeps none. */
function Codes(): ReactNode {
  const app = useApp();
  const { account } = useFacts();
  const [making, setMaking] = useState(false);
  const [shown, setShown] = useState(false);
  if (account === null) return null;
  const { codesLeft, codesTotal } = account;
  const open = (): void => {
    // Held from before the codes are asked for, so nothing takes their place on the screen.
    app.holdCodes(true);
    setMaking(true);
  };
  const close = (): void => {
    setMaking(false);
    setShown(false);
    app.holdCodes(false);
  };
  return (
    <>
      <div className="grid gap-2 border-t border-border pt-3">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          <span>{CODES.left(codesLeft, codesTotal)}</span>
          {codesLeft <= FEW_CODES ? (
            <Badge
              tone="attention"
              icon="triangle-alert"
              word={codesLeft === 0 ? CODES.noneBadge : CODES.fewBadge}
            />
          ) : null}
        </p>
        <p className="measure text-sm text-muted-foreground">
          {codesLeft <= FEW_CODES ? CODES.few : CODES.about}
        </p>
        <div>
          <Button onClick={open}>{CODES.new.button}</Button>
        </div>
      </div>
      <Sheet
        open={making}
        onClose={() => {
          if (!shown) return close();
          app.ask({
            title: CODES.new.closeTitle,
            body: CODES.new.closeBody,
            safe: CODES.new.stay,
            act: CODES.new.close,
            destructive: true,
            run: close,
          });
        }}
        title={CODES.new.title}
        side="centre"
      >
        <div className="p-4">
          <RecoveryCodes
            intro={[CODES.new.lead]}
            make={CODES.new.act}
            onShown={setShown}
            onDone={() => {
              app.say(CODES.new.replaced);
              close();
            }}
          />
        </div>
      </Sheet>
    </>
  );
}

/** Whether the authenticator app is on, and turning it on, off or over to another app. */
function AuthenticatorApp(): ReactNode {
  const app = useApp();
  const { account, server } = useFacts();
  const [doing, setDoing] = useState<"set-up" | "off" | null>(null);
  const [shown, setShown] = useState(false);
  // What the sheet is for stays the same while it is open, also once the app is on.
  const [replacing, setReplacing] = useState(false);
  const state = account?.authenticator ?? null;
  if (state === null) return null;
  const close = (): void => {
    setDoing(null);
    setShown(false);
  };
  return (
    <>
      <div className="grid gap-2 border-t border-border pt-3">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          <span>{AUTHENTICATOR.name}</span>
          {state.on ? (
            <Badge tone="good" icon="circle-check" word={AUTHENTICATOR.badge.on} />
          ) : (
            <Badge tone="quiet" icon="circle-pause" word={AUTHENTICATOR.badge.off} />
          )}
        </p>
        <p className="measure text-sm text-muted-foreground">
          {state.on ? AUTHENTICATOR.aboutOn : AUTHENTICATOR.aboutOff}
          {state.on && state.since !== null
            ? ` ${AUTHENTICATOR.since(exactTime(state.since, server.clock))}`
            : null}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => {
              setReplacing(state.on);
              setDoing("set-up");
            }}
          >
            {state.on ? AUTHENTICATOR.buttons.replace : AUTHENTICATOR.buttons.setUp}
          </Button>
          {state.on ? (
            <Button onClick={() => setDoing("off")}>{AUTHENTICATOR.buttons.off}</Button>
          ) : null}
        </div>
      </div>
      <Sheet
        open={doing === "set-up"}
        onClose={() => {
          if (!shown) return close();
          app.ask({
            title: AUTHENTICATOR.setup.closeTitle,
            body: [replacing ? AUTHENTICATOR.setup.closeReplace : AUTHENTICATOR.setup.closeBody],
            safe: AUTHENTICATOR.setup.stay,
            act: AUTHENTICATOR.setup.close,
            destructive: false,
            run: close,
          });
        }}
        title={replacing ? AUTHENTICATOR.setup.titleReplace : AUTHENTICATOR.setup.title}
        side="centre"
      >
        <div className="p-4">
          <AuthenticatorSetup onShown={setShown} onDone={close} />
        </div>
      </Sheet>
      <Sheet open={doing === "off"} onClose={close} title={AUTHENTICATOR.off.title} side="centre">
        <div className="p-4">
          <AuthenticatorOff
            onDone={() => {
              app.say(AUTHENTICATOR.off.done);
              close();
            }}
          />
        </div>
      </Sheet>
    </>
  );
}

/** Signing out here or everywhere, another password, and the recovery codes. Sync needs none of it. */
export function SignInSettings(): ReactNode {
  const app = useApp();
  const [changing, setChanging] = useState(false);
  const tell = (answer: Answer): void => {
    if (answer.kind !== "done") app.say(ACCOUNT.notSignedOut, { tone: "attention", ms: null });
  };
  return (
    <Section title="Sign-in">
      <Panel className="grid gap-3 p-4">
        <p className="measure text-sm text-muted-foreground">{ACCOUNT.lead}</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setChanging(true)}>Change the password…</Button>
          <Button onClick={() => void app.client.signOut(false).then(tell)}>Sign out</Button>
          <Button
            onClick={() =>
              app.ask({
                title: ACCOUNT.everywhereTitle,
                body: [ACCOUNT.everywhere],
                safe: "Cancel",
                act: "Sign out everywhere",
                destructive: false,
                run: () => void app.client.signOut(true).then(tell),
              })
            }
          >
            Sign out everywhere…
          </Button>
        </div>
        <Codes />
        <AuthenticatorApp />
        <Passkeys />
      </Panel>
      <Sheet
        open={changing}
        onClose={() => setChanging(false)}
        title="Change the password"
        side="centre"
      >
        <ChangePassword onClose={() => setChanging(false)} />
      </Sheet>
    </Section>
  );
}
