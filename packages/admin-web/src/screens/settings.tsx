/** Settings: colour themes, appearance controls, keyboard shortcuts, sign-in security, and server specs. */
import { count, plural } from "@obsidockd/ui";
import { type ReactNode, useSyncExternalStore } from "react";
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
import { KeyValues, PageHead, Panel, Section } from "../components/parts.js";
import { SetPicker } from "../components/set-picker.js";
import { Button } from "../components/ui/button.js";
import { Segments, Slider, SwitchRow } from "../components/ui/choice.js";
import { UpdateSettings } from "../components/update.js";
import { APPEARANCE, DONE, NOT_KNOWN, SERVER_SETTINGS, STORAGE } from "../words.js";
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

export function Settings(): ReactNode {
  const app = useApp();
  const { settings } = useFacts();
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
          <Section title="Server">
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
            <p className="measure pt-2 text-sm text-muted-foreground">{SERVER_SETTINGS.where}</p>
          </Section>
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
