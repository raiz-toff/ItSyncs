/** Settings: colour themes, appearance controls, keyboard shortcuts, sign-in security, and server specs. */
import { count, plural } from "@obsidockd/ui";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { useApp, useFacts } from "../app-state.js";
import {
  DEFAULT_APPEARANCE,
  DEFAULT_SET,
  DENSITIES,
  type Density,
  getAppearance,
  MODES,
  MOTIONS,
  type Mode,
  type Motion,
  resetAppearance,
  setAppearance,
  shownSet,
  subscribeAppearance,
  systemIsDark,
  TEXT_SIZES,
  type TextSize,
} from "../appearance.js";
import { ProofForm } from "../components/authenticator.js";
import { KeyValues, PageHead, Panel, Section } from "../components/parts.js";
import { SetPicker } from "../components/set-picker.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Segments, Slider, SwitchRow } from "../components/ui/choice.js";
import { Field } from "../components/ui/field.js";
import { Sheet } from "../components/ui/overlay.js";
import { UpdateSettings } from "../components/update.js";
import { APPEARANCE, DONE, FIRST, NOT_KNOWN, SERVER_SETTINGS, STORAGE } from "../words.js";
import { SignInSettings } from "./sign-in-settings.js";

const MODE_WORDS: Readonly<Record<Mode, string>> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};
const DENSITY_WORDS: Readonly<Record<Density, string>> = {
  comfortable: "Comfortable",
  compact: "Compact",
};
const MOTION_WORDS: Readonly<Record<Motion, string>> = {
  system: "As the system",
  reduce: "Reduced",
};

function Line({
  label,
  help = null,
  children,
}: {
  readonly label: string;
  readonly help?: string | null;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <div className="grid gap-2 p-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,300px)] sm:items-center sm:gap-4">
      <div>
        <p className="font-medium">{label}</p>
        {help === null ? null : <p className="measure text-sm text-muted-foreground">{help}</p>}
      </div>
      {children}
    </div>
  );
}

function Appearance(): ReactNode {
  const app = useApp();
  const { settings } = useFacts();
  const a = useSyncExternalStore(subscribeAppearance, getAppearance, () => DEFAULT_APPEARANCE);
  const serverSet = settings.defaultSet;
  const now = shownSet(a, serverSet);
  const mode = a.mode === "system" ? (systemIsDark() ? "dark" : "light") : a.mode;
  const untouched = JSON.stringify(a) === JSON.stringify(DEFAULT_APPEARANCE);
  return (
    <Section
      title="Appearance"
      action={
        <Button
          variant="quiet"
          off={untouched ? "Nothing was changed." : null}
          onClick={() => {
            const before = a;
            resetAppearance();
            app.say("The look is back to its default.", {
              ms: 10_000,
              undo: () => setAppearance(before),
            });
          }}
        >
          Reset
        </Button>
      }
    >
      <Panel>
        <div className="p-4">
          <p className="font-semibold">{APPEARANCE.set}</p>
          <p className="measure pb-3 text-sm text-muted-foreground">{APPEARANCE.keep}</p>
          <SetPicker value={now} mode={mode} onValue={(set) => setAppearance({ set })} />
        </div>
        <div className="rows border-t border-border">
          <Line label={APPEARANCE.mode}>
            <Segments
              label={APPEARANCE.mode}
              value={a.mode}
              options={MODES.map((value) => ({ value, label: MODE_WORDS[value] }))}
              onValue={(m) => setAppearance({ mode: m })}
            />
          </Line>
          <Line
            label={APPEARANCE.density}
            help="Compact is for a mouse. On a touch screen everything stays large."
          >
            <Segments
              label={APPEARANCE.density}
              value={a.density}
              options={DENSITIES.map((value) => ({ value, label: DENSITY_WORDS[value] }))}
              onValue={(density) => setAppearance({ density })}
            />
          </Line>
          <Line label={APPEARANCE.text} help={`${a.text} %`}>
            <Slider
              label={APPEARANCE.text}
              value={a.text}
              values={TEXT_SIZES}
              text={`${a.text} per cent`}
              onValue={(text) => setAppearance({ text: text as TextSize })}
            />
          </Line>
          <Line label={APPEARANCE.motion}>
            <Segments
              label={APPEARANCE.motion}
              value={a.motion}
              options={MOTIONS.map((value) => ({ value, label: MOTION_WORDS[value] }))}
              onValue={(motion) => setAppearance({ motion })}
            />
          </Line>
          {app.client.offers("set-default-set") ? (
            <Line
              label={APPEARANCE.serverDefault}
              help={
                serverSet === now || (serverSet === null && now === DEFAULT_SET)
                  ? "These colours are the default of this server."
                  : "For the owner of the server. A person who chose colours keeps them."
              }
            >
              <div className="sm:justify-self-end">
                <Button
                  onClick={() =>
                    void app.send([{ kind: "set-default-set", set: now }], DONE.defaultSet)
                  }
                >
                  Make these the default
                </Button>
              </div>
            </Line>
          ) : null}
        </div>
      </Panel>
    </Section>
  );
}

function ServerAddressSheet({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactNode {
  const app = useApp();
  const { account, settings } = useFacts();
  const hereOrigin =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? window.location.origin
      : null;
  const [typed, setTyped] = useState<string>(() => settings.address ?? hereOrigin ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<"reached" | string | null>(null);
  const needSecond = account?.authenticator?.on === true && !account.authenticator.proved;

  const normalizedOf = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
    return `https://${trimmed}`;
  };

  return (
    <Sheet open={open} onClose={onClose} title={SERVER_SETTINGS.address.title} side="centre">
      <div className="grid gap-4 p-4">
        <p className="measure text-muted-foreground">{SERVER_SETTINGS.address.lead}</p>
        <div className="grid gap-2 rounded-md border border-border bg-card p-3 text-sm text-muted-foreground">
          <p className="measure">{SERVER_SETTINGS.address.tailscale}</p>
          <p className="measure">{SERVER_SETTINGS.address.domain}</p>
          <p className="measure">{SERVER_SETTINGS.address.phones}</p>
        </div>
        <Field
          label={SERVER_SETTINGS.address.label}
          name="serverAddress"
          type="url"
          inputMode="url"
          value={typed}
          help={SERVER_SETTINGS.address.help}
          problem={problem}
          onChange={(e) => {
            setTyped(e.target.value);
            setProblem(null);
            setTest(null);
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            busy={testing ? "Checking…" : null}
            onClick={() => {
              const candidate = normalizedOf(typed);
              if (candidate === "") {
                setProblem(SERVER_SETTINGS.address.empty);
                return;
              }
              setTyped(candidate);
              setTesting(true);
              setProblem(null);
              void app.client
                .selfTest(candidate)
                .then((answer) => {
                  if (answer.kind !== "ok") setTest(SERVER_SETTINGS.address.noAnswer);
                  else {
                    setTest(
                      answer.value.reached
                        ? "reached"
                        : (answer.value.cause ?? FIRST.https.notReached),
                    );
                  }
                })
                .finally(() => setTesting(false));
            }}
          >
            {SERVER_SETTINGS.address.test}
          </Button>
          {hereOrigin !== null && normalizedOf(typed) !== hereOrigin ? (
            <Button
              onClick={() => {
                setTyped(hereOrigin);
                setProblem(null);
                setTest(null);
              }}
            >
              {SERVER_SETTINGS.address.useHere}
            </Button>
          ) : null}
        </div>
        {test === null ? null : (
          <p role="status" className="measure grid justify-items-start gap-2 text-sm">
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
        <p className="measure text-sm text-muted-foreground">{SERVER_SETTINGS.address.impact}</p>
        <ProofForm
          act={SERVER_SETTINGS.address.save}
          needSecond={needSecond}
          noAnswer={SERVER_SETTINGS.address.noAnswer}
          refused={SERVER_SETTINGS.address.refused}
          cancel={{ words: "Cancel", run: onClose }}
          run={async (proof) => {
            const candidate = normalizedOf(typed);
            if (candidate === "") {
              setProblem(SERVER_SETTINGS.address.empty);
              return null;
            }
            const answer = await app.client.setServerAddress(candidate, proof);
            if (answer.kind === "done") {
              app.say(DONE.addressSaved);
              onClose();
              return null;
            }
            return answer;
          }}
        />
      </div>
    </Sheet>
  );
}

export function Settings(): ReactNode {
  const app = useApp();
  const { settings } = useFacts();
  const [editingAddress, setEditingAddress] = useState(false);
  const canEditAddress = app.client.offers("server-address");
  const days = settings.historyDays;
  return (
    <>
      <PageHead title="Settings" />
      <div className="grid gap-x-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0">
          <Appearance />
        </div>
        <div className="min-w-0 max-lg:pt-6">
          <Section title="Keyboard">
            <Panel>
              <SwitchRow
                label="Use single keys"
                help="Press ? to see them. Ctrl K or Cmd K always opens Find."
                checked={app.singleKeys}
                onChecked={app.setSingleKeys}
              />
            </Panel>
          </Section>
          {app.client.offers("sign-in") ? <SignInSettings /> : null}
          <Section
            title="Server"
            action={
              canEditAddress ? (
                <Button onClick={() => setEditingAddress(true)}>
                  {SERVER_SETTINGS.address.change}
                </Button>
              ) : undefined
            }
          >
            <Panel className="px-4 py-2">
              <KeyValues
                rows={[
                  ["Address for devices", settings.address ?? SERVER_SETTINGS.notSet],
                  ["Secure connection", settings.https ?? NOT_KNOWN],
                  [
                    "History",
                    settings.keepsEveryVersion
                      ? STORAGE.everyVersion
                      : days === null
                        ? NOT_KNOWN
                        : plural(days, "Kept for {n} day", "Kept for {n} days"),
                  ],
                  ...(settings.deletesInOneGo === null
                    ? []
                    : ([
                        [
                          "Deletes at once before the server asks you",
                          count(settings.deletesInOneGo),
                        ],
                      ] as const)),
                  [
                    "Deletes in 24 hours before the server asks you",
                    settings.deletesInOneDay === null ? NOT_KNOWN : count(settings.deletesInOneDay),
                  ],
                  ["Version", settings.version ?? NOT_KNOWN],
                ]}
              />
            </Panel>
            <p className="measure pt-2 text-sm text-muted-foreground">
              {canEditAddress ? SERVER_SETTINGS.whereSome : SERVER_SETTINGS.where}
            </p>
          </Section>
          {editingAddress ? (
            <ServerAddressSheet open={editingAddress} onClose={() => setEditingAddress(false)} />
          ) : null}
          <UpdateSettings />
          <Section title="About">
            <Panel className="grid gap-2 p-4">
              <p>ItSyncs is free software under the AGPL-3.0 licence.</p>
              <p>
                <a
                  href="./licences.txt"
                  className="inline-flex min-h-target items-center text-link underline"
                >
                  The licences of its parts
                </a>
              </p>
              <p className="text-sm text-muted-foreground">
                ItSyncs is not affiliated with Obsidian.
              </p>
            </Panel>
          </Section>
        </div>
      </div>
    </>
  );
}
