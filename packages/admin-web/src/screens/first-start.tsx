/** First-start onboarding wizard: 8-step guided server setup inside a centered precision card. */
import { type SetupProblem, setupModel } from "@obsidockd/ui-admin";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useApp } from "../app-state.js";
import { AuthenticatorSetup } from "../components/authenticator.js";
import { Logo } from "../components/logo.js";
import { Panel } from "../components/parts.js";
import { PasskeyFirst } from "../components/passkeys.js";
import { RecoveryCodes } from "../components/recovery-codes.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { RadioGroup } from "../components/ui/choice.js";
import { Field } from "../components/ui/field.js";
import { CommandLine, commandHelp, Unbroken } from "../components/update.js";
import { longEnough, setupCodeProblem } from "../lib/passwords.js";
import { problemWords, refusalWords } from "../refusals.js";
import { AUTHENTICATOR, CODES, FIRST, NEW_VAULT, PASSKEYS, UPDATES } from "../words.js";
import { AddDevice } from "./add-device.js";

type Step = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

function Steps({ step }: { readonly step: Step }): ReactNode {
  return (
    <div className="pb-6">
      <p className="text-xs font-semibold text-muted-foreground tabular-nums">
        Step {step + 1} of {FIRST.steps.length}: {FIRST.steps[step]}
      </p>
      <div aria-hidden="true" className="grid grid-cols-8 gap-1 pt-2">
        {FIRST.steps.map((name, i) => (
          <span
            key={name}
            className={`h-[4px] rounded-full ${i <= step ? "bg-primary" : "bg-muted"}`}
          />
        ))}
      </div>
    </div>
  );
}

function Title({ children }: { readonly children: ReactNode }): ReactNode {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <h1 ref={ref} tabIndex={-1} className="pb-1 text-xl font-semibold tracking-tight outline-none">
      {children}
    </h1>
  );
}

const NO_ANSWER = problemWords("cant-load");

export function FirstStart(): ReactNode {
  const app = useApp();
  const { client, snapshot } = app;
  const first = snapshot.firstStart;
  const [step, setStep] = useState<Step>(0);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [codeProblem, setCodeProblem] = useState<SetupProblem | "no-answer" | null>(null);
  const [path, setPath] = useState("tailscale");
  const [address, setAddress] = useState<string | null>(first?.address ?? null);
  const [test, setTest] = useState<"reached" | string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [second, setSecond] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  if (first === null) return null;
  const vaultsConfigured = snapshot.facts?.settings.vaultsExplicit === true;
  const afterPasskey: Step = client.offers("create-vault") && !vaultsConfigured ? 6 : 7;
  const afterApp = (): Step => (client.offers("passkeys") ? 5 : afterPasskey);
  const afterCodes = (): Step => (client.offers("authenticator") ? 4 : afterApp());

  const form =
    (run: (data: FormData) => Promise<void>) =>
    (e: FormEvent<HTMLFormElement>): void => {
      e.preventDefault();
      if (busy) return;
      const data = new FormData(e.currentTarget);
      setBusy(true);
      setProblem(null);
      setSecond(null);
      void run(data).finally(() => setBusy(false));
    };
  const next = (words: string, off: string | null = null): ReactNode => (
    <Button
      type="submit"
      variant="primary"
      className="max-sm:w-full"
      off={busy ? "The answer is on its way." : off}
    >
      {words}
    </Button>
  );
  const vm = setupModel({
    appName: "ItSyncs",
    command: first.command,
    ...(first.runsIn === undefined ? {} : { where: first.runsIn }),
    typed: code,
    problem: codeProblem === "no-answer" ? null : codeProblem,
  });

  const steps: Readonly<Record<Step, () => ReactNode>> = {
    0: () => (
      <form
        className="grid gap-4"
        noValidate
        onSubmit={form(async (data) => {
          const typed = String(data.get("code") ?? "").trim();
          setCode(typed);
          const answer = await client.checkCode(typed);
          if (answer.kind === "ok") {
            setCodeProblem(null);
            setStep(1);
          } else setCodeProblem(answer.kind === "problem" ? answer.problem : "no-answer");
        })}
      >
        <Title>{vm.title}</Title>
        {vm.lead.map((line) => (
          <p key={line} className="measure text-muted-foreground">
            {line}
          </p>
        ))}
        <div className="grid gap-1">
          <CommandLine command={vm.command} />
          {first.runsIn === undefined ? null : (
            <p className="measure text-sm text-muted-foreground">
              <Unbroken text={commandHelp(first.runsIn, first.withData === true)} />
            </p>
          )}
        </div>
        {vm.field === null ? null : (
          <Field
            label={vm.field.label}
            name="code"
            help={vm.field.help}
            problem={
              codeProblem === "no-answer"
                ? "The server gave no answer. Nothing was changed. Try again."
                : vm.field.problem
            }
            defaultValue={code}
            code
            required
            autoComplete="one-time-code"
          />
        )}
        {vm.problem === null ? null : (
          <p role="alert" className="measure text-stopped">
            {vm.problem}
          </p>
        )}
        <div>{next(vm.buttons[0]?.label ?? "Continue")}</div>
      </form>
    ),
    1: () => (
      <form
        className="grid gap-4"
        noValidate
        onSubmit={form(async (data) => {
          const raw = String(data.get("address") ?? "").trim();
          const normalized =
            raw === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
          if (test === "reached") {
            if (first.secure) {
              setAddress(normalized);
              return setStep(2);
            }
            return setProblem(FIRST.https.plain);
          }
          const answer = await client.selfTest(normalized);
          if (answer.kind !== "ok")
            setProblem(`${NO_ANSWER.safe} The server gave no answer. Try again.`);
          else {
            if (answer.value.reached) setAddress(normalized);
            setTest(
              answer.value.reached ? "reached" : (answer.value.cause ?? FIRST.https.notReached),
            );
          }
        })}
      >
        <Title>{FIRST.https.title}</Title>
        <p className="measure text-muted-foreground">{FIRST.https.lead}</p>
        <RadioGroup.Root
          aria-label={FIRST.https.title}
          value={path}
          onValueChange={setPath}
          className="rows overflow-hidden rounded-md border border-border bg-card"
        >
          {FIRST.https.paths.map((p) => (
            <RadioGroup.Item
              key={p.id}
              value={p.id}
              className="group flex w-full items-center gap-3 px-4 py-3 text-start hover:bg-hover"
            >
              <span className="flex size-icon flex-none items-center justify-center rounded-full border border-input group-data-[state=checked]:border-primary">
                <RadioGroup.Indicator className="block size-[10px] rounded-full bg-primary" />
              </span>
              <span className="min-w-0">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-semibold">{p.name}</span>
                  {p.tag === null ? null : (
                    <span className="text-xs font-medium text-muted-foreground">{p.tag}</span>
                  )}
                </span>
                <span className="measure block text-sm text-muted-foreground">{p.about}</span>
              </span>
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
        <Field
          label="Address of the server"
          name="address"
          type="url"
          inputMode="url"
          defaultValue={address ?? first.address ?? ""}
          help="The address you type on your devices. It starts with https."
          problem={problem}
          required
          onChange={() => setTest(null)}
        />
        {test === null ? null : (
          <p role="status" className="measure grid justify-items-start gap-2">
            {test === "reached" ? (
              <>
                <Badge tone="good" icon="circle-check" word="Reached" />
                <span>{FIRST.https.reached}</span>
              </>
            ) : (
              <>
                <Badge tone="attention" icon="triangle-alert" word="Not reached" />
                <span>{test}</span>
              </>
            )}
          </p>
        )}
        <div>{next(test === "reached" ? "Continue" : "Test the connection")}</div>
      </form>
    ),
    2: () => (
      <form
        className="grid gap-4"
        noValidate
        onSubmit={form(async (data) => {
          const one = String(data.get("password") ?? "");
          const two = String(data.get("again") ?? "");
          if (!longEnough(one)) return setProblem(FIRST.password.short);
          if (one !== two) return setSecond(FIRST.password.different);
          const answer = await client.createAdmin(one, address);
          if (answer.kind === "done") {
            const made = await client.newRecoveryCodes(null);
            if (made.kind === "made") setCodes(made.codes);
            const none = made.kind === "refused" && made.reason === "no-such-route";
            return setStep(none ? afterPasskey : 3);
          }
          const code = answer.kind === "refused" ? setupCodeProblem(answer.reason) : null;
          if (code !== null) {
            setCodeProblem(code);
            return setStep(0);
          }
          setProblem(
            answer.kind === "no-answer"
              ? "The server gave no answer. It is not known whether the admin was made. Load the page again."
              : refusalWords(answer.reason).what,
          );
        })}
      >
        <Title>{FIRST.password.title}</Title>
        <p className="measure text-muted-foreground">{FIRST.password.lead}</p>
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          help={FIRST.password.short}
          problem={problem}
          required
        />
        <Field
          label="The same password again"
          name="again"
          type="password"
          autoComplete="new-password"
          problem={second}
          required
        />
        <div>{next("Continue")}</div>
      </form>
    ),
    3: () => (
      <div className="grid gap-4">
        <Title>{CODES.title}</Title>
        <RecoveryCodes
          initial={codes}
          intro={[CODES.lead, CODES.makes]}
          make={CODES.show}
          onDone={() => setStep(afterCodes())}
        />
      </div>
    ),
    4: () => (
      <div className="grid gap-4">
        <Title>{AUTHENTICATOR.first.title}</Title>
        {settingUp ? (
          <AuthenticatorSetup
            cancel={{ words: AUTHENTICATOR.first.skip, run: () => setStep(afterApp()) }}
            onDone={() => setStep(afterApp())}
          />
        ) : (
          <>
            <p className="measure text-muted-foreground">{AUTHENTICATOR.aboutOff}</p>
            <p className="measure text-muted-foreground">{AUTHENTICATOR.first.optional}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                className="max-sm:w-full"
                onClick={() => setSettingUp(true)}
              >
                {AUTHENTICATOR.first.act}
              </Button>
              <Button className="max-sm:w-full" onClick={() => setStep(afterApp())}>
                {AUTHENTICATOR.first.skip}
              </Button>
            </div>
          </>
        )}
      </div>
    ),
    5: () => (
      <div className="grid gap-4">
        <Title>{PASSKEYS.first.title}</Title>
        <PasskeyFirst onNext={() => setStep(afterPasskey)} />
      </div>
    ),
    6: () => (
      <form
        className="grid gap-4"
        noValidate
        onSubmit={form(async (data) => {
          const name = String(data.get("name") ?? "").trim();
          if (name === "") return setProblem(FIRST.vault.empty);
          const answer = await client.act({ kind: "create-vault", name, firstStart: true });
          if (answer.kind === "done") return setStep(7);
          if (answer.kind === "refused" && answer.reason === "vault-exists") {
            return setProblem(NEW_VAULT.create.exists);
          }
          if (answer.kind === "refused" && answer.reason === "bad-vault-name") {
            return setProblem(NEW_VAULT.create.badName);
          }
          setProblem(
            answer.kind === "no-answer"
              ? "The server gave no answer. It is not known whether the vault was made. Try again."
              : refusalWords(answer.reason).what,
          );
        })}
      >
        <Title>{FIRST.vault.title}</Title>
        <p className="measure text-muted-foreground">{FIRST.vault.lead}</p>
        <Field
          label="Name of the vault"
          name="name"
          problem={problem}
          required
          maxLength={60}
          autoComplete="off"
        />
        <div>{next("Create the vault")}</div>
      </form>
    ),
    7: () => (
      <div className="grid gap-4">
        <Title>{FIRST.device.title}</Title>
        <p className="measure text-muted-foreground">{FIRST.device.lead}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => setPairing(true)}>
            Add a device
          </Button>
          <Button onClick={() => void client.signIn("")}>Later</Button>
        </div>
        {snapshot.facts?.settings.update?.check === "on" ? (
          <p className="measure border-t border-border pt-4 text-sm text-muted-foreground">
            {UPDATES.firstStart}
          </p>
        ) : null}
        <AddDevice
          open={pairing}
          onClose={() => {
            setPairing(false);
            void client.signIn("");
          }}
        />
      </div>
    ),
  };
  return (
    <main id="main" className="mx-auto grid max-w-[560px] gap-4 px-4 py-8">
      <p className="flex items-center gap-2 text-md font-semibold tracking-tight">
        <Logo className="size-[28px]" joining />
        <span>ItSyncs</span>
      </p>
      <Panel className="p-4 sm:p-6">
        <Steps step={step} />
        <div key={step}>{steps[step]()}</div>
      </Panel>
      <p className="text-xs text-subtle">{vm.footer}</p>
    </main>
  );
}
