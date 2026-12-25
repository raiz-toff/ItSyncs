/**
 * A newer version of ItSyncs (spec 011): the notice on the Overview, its part of Settings, and the
 * steps of an update. Answers (constitution X): What do I do?
 *
 * The server only tells. Nothing here updates anything, and nothing GitHub wrote is shown: the page
 * shows a version that was read as three numbers, and links it builds from fixed addresses.
 */
import { relative } from "@obsidockd/ui";
import { Fragment, type ReactNode, useState } from "react";
import { copyText, useApp, useFacts } from "../app-state.js";
import type { RunsIn, UpdateFacts } from "../data/facts.js";
import { COMMAND_HELP, UPDATE_LINKS, UPDATES, type UpdateStep } from "../words.js";
import { Details, Panel, Section, Time } from "./parts.js";
import { Button } from "./ui/button.js";
import { SwitchRow } from "./ui/choice.js";
import { Icon } from "./ui/icon.js";
import { Sheet, SheetBody } from "./ui/overlay.js";

const LINK = "inline-flex min-h-target items-center rounded-sm text-link underline";

/** One line to run on the server's computer, with a button that copies it. */
export function CommandLine({
  command,
  label = "Copy the command",
}: {
  readonly command: string;
  readonly label?: string;
}): ReactNode {
  const app = useApp();
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted ps-3">
      <code
        className="min-w-0 flex-1 overflow-x-auto py-2 font-mono text-sm"
        dir="ltr"
        translate="no"
      >
        <Unbroken text={command} />
      </code>
      <Button variant="icon" onClick={() => void copyText(app, command)} aria-label={label}>
        <Icon name="files" />
      </Button>
    </div>
  );
}

/**
 * A text whose words stay whole: a line breaks at a space and nowhere else, so `--port` and
 * `reset-code` are never cut at a hyphen. The text itself is unchanged, and is copied as it is.
 */
export function Unbroken({ text }: { readonly text: string }): ReactNode {
  const words = text.split(" ");
  return words.map((word, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the words of one fixed text
    <Fragment key={i}>
      <span className="whitespace-nowrap">{word}</span>
      {i < words.length - 1 ? " " : null}
    </Fragment>
  ));
}

/** The line under a command that says where to run it, for the way the server was started. */
export function commandHelp(runsIn: RunsIn, withData: boolean): string {
  if (runsIn === "try") return withData ? COMMAND_HELP.tryData : COMMAND_HELP.try;
  return COMMAND_HELP[runsIn];
}

/** A link to GitHub. It opens in a new tab, and tells that page nothing about this one. */
function Outside({
  href,
  children,
}: {
  readonly href: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>
      {children}
      <span className="sr-only"> ({UPDATES.newTab})</span>
    </a>
  );
}

function stepsFor(update: UpdateFacts): readonly UpdateStep[] {
  const steps = UPDATES.steps[update.runsIn];
  const { start } = update;
  if (update.runsIn !== "try" || start === null) return steps;
  // The try is started again with the port it has now.
  return steps.map((step) =>
    step.commands.some((c) => c.endsWith(" start")) ? { ...step, commands: [start] } : step,
  );
}

/** The steps of one way to update, numbered, each line with a button that copies it. */
function Steps({
  steps,
  dataHint,
}: {
  readonly steps: readonly UpdateStep[];
  /** A try with a data folder of its own: its commands need the same `--data`. */
  readonly dataHint: boolean;
}): ReactNode {
  return (
    <ol className="grid gap-4">
      {steps.map((step, i) => (
        <li key={step.text} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
          <span className="font-medium tabular-nums" aria-hidden="true">
            {i + 1}.
          </span>
          <div className="grid min-w-0 gap-2">
            <p className="measure">
              <span className="sr-only">Step {i + 1}: </span>
              {step.text}
            </p>
            {step.commands.map((command) => (
              <CommandLine
                key={command}
                command={command}
                label={`${UPDATES.steps.copy}: ${command}`}
              />
            ))}
            {dataHint && step.commands.length === 1 ? (
              <p className="measure text-sm text-muted-foreground">
                <Unbroken text={COMMAND_HELP.tryData} />
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/**
 * With Docker the server is either the published image or built from the source, and the page cannot
 * see which. It shows both ways, the usual one first, each under a sentence that says whom it is for.
 */
function DockerWays(): ReactNode {
  const { steps } = UPDATES;
  return (
    <>
      <section className="grid gap-3" data-update-way="image">
        <p className="measure font-medium">{steps.dockerFor.image}</p>
        <Steps steps={steps.docker} dataHint={false} />
      </section>
      <section className="grid gap-3" data-update-way="source">
        <p className="measure font-medium">{steps.dockerFor.source}</p>
        <Steps steps={steps.dockerSource} dataHint={false} />
      </section>
      <p className="measure">{steps.plugin}</p>
    </>
  );
}

export function HowToUpdate({
  open,
  onClose,
  update,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly update: UpdateFacts;
}): ReactNode {
  return (
    <Sheet open={open} onClose={onClose} title={UPDATES.how} about={UPDATES.steps.lead}>
      <SheetBody>
        {update.runsIn === "docker" ? (
          <DockerWays />
        ) : (
          <Steps steps={stepsFor(update)} dataHint={update.runsIn === "try" && update.withData} />
        )}
        {update.runsIn === "try" ? null : (
          <p className="measure text-muted-foreground">{UPDATES.steps.after}</p>
        )}
        <p>
          {update.runsIn === "try" ? (
            <Outside href={UPDATE_LINKS.tryGuide}>{UPDATES.steps.tryGuide}</Outside>
          ) : (
            <Outside href={UPDATE_LINKS.guide}>{UPDATES.steps.guide}</Outside>
          )}
        </p>
      </SheetBody>
    </Sheet>
  );
}

/** The two links of a newer version: what it brings, and how to get it. */
function Links({
  latest,
  onHow,
}: {
  readonly latest: string;
  readonly onHow: () => void;
}): ReactNode {
  return (
    <span className="flex flex-wrap items-center gap-x-4">
      <Outside href={UPDATE_LINKS.release(latest)}>{UPDATES.whatIsNew}</Outside>
      <button type="button" className={LINK} onClick={onHow}>
        {UPDATES.how}
      </button>
    </span>
  );
}

/**
 * On the Overview: a newer version exists. It is information, not something that needs the owner now,
 * so it is no part of "Needs attention". It can be hidden for this version, and comes back for the
 * next one.
 */
export function UpdateNotice(): ReactNode {
  const app = useApp();
  const { settings } = useFacts();
  const [how, setHow] = useState(false);
  const update = settings.update ?? null;
  if (update === null || update.check !== "on") return null;
  const { latest } = update;
  if (latest === null || update.dismissed) return null;
  const hide = async (): Promise<void> => {
    const answer = await app.client.act({ kind: "dismiss-update", target: latest });
    if (answer.kind !== "done") return app.say(UPDATES.noAnswer, { tone: "attention", ms: null });
    app.say(UPDATES.hidden, {
      ms: 10_000,
      undo: () => void app.client.act({ kind: "show-update", target: latest }),
    });
  };
  return (
    <section aria-label={UPDATES.title} className="pt-6" data-update-notice="">
      <div
        data-panel=""
        className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 rounded-lg border border-border bg-card py-1 ps-4 pe-1 shadow-lift"
      >
        <span className="flex min-h-target items-center">
          <Icon name="circle-arrow-up" className="text-info" />
        </span>
        <div className="min-w-0 py-2">
          <p className="measure font-medium">{UPDATES.available(latest, update.current)}</p>
          <Links latest={latest} onHow={() => setHow(true)} />
        </div>
        <Button variant="icon" onClick={() => void hide()} aria-label={UPDATES.hide}>
          <Icon name="x" />
        </Button>
      </div>
      <HowToUpdate open={how} onClose={() => setHow(false)} update={update} />
    </section>
  );
}

/** The sentence that says where the server stands. */
function standing(update: UpdateFacts): string {
  if (update.check !== "on") return `${UPDATES.off} ${UPDATES.have(update.current)}`;
  if (update.latest !== null) return UPDATES.available(update.latest, update.current);
  if (update.result === "current") return UPDATES.upToDate(update.current);
  return UPDATES.have(update.current);
}

/** In Settings: the version, the last check and its result, "Check now", and the switch. */
export function UpdateSettings(): ReactNode {
  const app = useApp();
  const { settings, server } = useFacts();
  const [busy, setBusy] = useState(false);
  const [how, setHow] = useState(false);
  const update = settings.update ?? null;
  if (update === null) return null;
  const on = update.check === "on";

  const check = async (): Promise<void> => {
    setBusy(true);
    try {
      const answer = await app.client.act({ kind: "check-for-update" });
      if (answer.kind === "no-answer") {
        return app.say(UPDATES.noAnswer, { tone: "attention", ms: null });
      }
      if (answer.kind === "refused") return app.say(UPDATES.tooSoon, { ms: 6000 });
      const now = app.client.getSnapshot().facts?.settings.update ?? null;
      if (now === null) return;
      if (now.result === "not-reached") {
        return app.say(UPDATES.notReached, { tone: "quiet", text: UPDATES.notReachedHelp });
      }
      app.say(standing(now));
    } finally {
      setBusy(false);
    }
  };

  const turn = async (to: boolean): Promise<void> => {
    const answer = await app.client.act({ kind: "set-update-check", on: to });
    if (answer.kind === "done") return app.say(to ? UPDATES.turnedOn : UPDATES.turnedOff);
    app.say(UPDATES.noAnswer, { tone: "attention", ms: null });
  };

  return (
    <Section title={UPDATES.title}>
      <Panel>
        <div className="grid gap-1 p-4" data-update-state={update.result ?? update.check}>
          <p className="measure font-medium">{standing(update)}</p>
          {on && update.latest !== null ? (
            <Links latest={update.latest} onHow={() => setHow(true)} />
          ) : null}
          {on ? (
            <p className="measure text-sm text-muted-foreground">
              {update.checkedAt === null ? (
                UPDATES.notYet
              ) : (
                <>
                  {UPDATES.lastChecked} <Time time={relative(update.checkedAt, server.clock)} />.
                  {update.result === "not-reached"
                    ? ` ${UPDATES.notReached} ${UPDATES.notReachedHelp}`
                    : null}
                </>
              )}
            </p>
          ) : null}
          {update.check === "off-by-setting" ? (
            <>
              <p className="measure pb-2 text-sm text-muted-foreground">{UPDATES.offBySetting}</p>
              <Details lines={UPDATES.details} />
            </>
          ) : null}
          {on ? (
            <div className="pt-2">
              <Button onClick={() => void check()} busy={busy ? UPDATES.checking : null}>
                {UPDATES.checkNow}
              </Button>
            </div>
          ) : null}
        </div>
        {update.check === "off-by-setting" ? null : (
          <div className="border-t border-border" data-update-switch="">
            <SwitchRow
              label={UPDATES.switch}
              help={UPDATES.switchHelp}
              checked={on}
              onChecked={(to) => void turn(to)}
            />
          </div>
        )}
      </Panel>
      <p className="measure pt-2 text-sm text-muted-foreground">{UPDATES.about}</p>
      <HowToUpdate open={how} onClose={() => setHow(false)} update={update} />
    </Section>
  );
}
