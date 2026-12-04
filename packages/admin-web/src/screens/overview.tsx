/** Answers (constitution X): Is my data safe? Is it synced? What do I do? */
import { bannerModel, healthModel } from "@obsidockd/ui-admin";
import { type ReactNode, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { DeviceLine } from "../components/device-line.js";
import { Row, Rows, Section, WordBadge } from "../components/parts.js";
import { Badge, TONE_TEXT } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Icon } from "../components/ui/icon.js";
import { UpdateNotice } from "../components/update.js";
import { decisionsOf } from "../lib/decide.js";
import { DECIDE, DEVICE_STATE_NOT_TOLD, NEW_VAULT, type PageName } from "../words.js";
import { Activity } from "./activity.js";
import { AddDevice } from "./add-device.js";
import { AddVault } from "./vaults.js";

const GO: Readonly<Record<string, PageName>> = {
  "go-decisions": "decisions",
  "go-vaults": "vaults",
  "go-devices": "devices",
  "go-alerts": "alerts",
  "go-health": "health",
};

/** Beside the sentence it is about, one word is enough. */
const SHORT: Readonly<Record<string, string>> = {
  "go-decisions": "Review",
  "go-vaults": "Show",
  "go-devices": "Show",
};

const MARK = { good: "circle-check", busy: "refresh-cw", attention: "triangle-alert" } as const;

export function Overview(): ReactNode {
  const app = useApp();
  const facts = useFacts();
  const [adding, setAdding] = useState(false);
  const [vault, setVault] = useState(false);
  const vm = healthModel(facts.server);
  const paused = bannerModel(facts.server) !== null;
  // The message at the top of the page says it already, with its button.
  const waiting = decisionsOf(facts.server);
  const needs = vm.needs
    .filter((n) => n.id !== "pause")
    .map((n) =>
      n.id === "deletes"
        ? {
            ...n,
            text: DECIDE.requests(waiting.deletes.length),
            safe: DECIDE.requestFiles(waiting.files),
          }
        : n.id === "findings"
          ? { ...n, text: DECIDE.disk, safe: DECIDE.diskFiles(waiting.diskFiles) }
          : n,
    );
  const noVault = facts.server.vaults.length === 0;
  const noDevice = facts.server.devices.length === 0;
  const start = !paused && (noVault || noDevice);
  const lead = facts.deviceStateKnown ? vm.lead : DEVICE_STATE_NOT_TOLD.lead;
  return (
    <>
      <div className="grid gap-x-8 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">
          <div className="flex items-start gap-4">
            <span className="flex h-[40px] w-[40px] items-center justify-center">
              <Icon
                name={MARK[vm.tone as keyof typeof MARK] ?? "info"}
                size="large"
                className={TONE_TEXT[vm.tone]}
              />
            </span>
            <div className="min-w-0">
              <h1 tabIndex={-1} className="text-2xl font-bold tracking-tight outline-none">
                {vm.sentence}
              </h1>
              <p className="measure pt-1 text-muted-foreground">
                {start && noVault ? NEW_VAULT.none : lead}
              </p>
              {start ? (
                <div className="pt-4">
                  <Button
                    variant={noVault ? "plain" : "primary"}
                    onClick={() => (noVault ? setVault(true) : setAdding(true))}
                  >
                    {noVault ? NEW_VAULT.how : "Add a device"}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>

          {needs.length === 0 ? null : (
            <div className="pt-8">
              <Rows label="Needs attention">
                {needs.map((need, i) => (
                  <Row
                    key={need.id}
                    icon="triangle-alert"
                    iconTone="attention"
                    title={need.text}
                    sub={need.safe}
                    action={
                      <Button
                        variant={i === 0 && !paused && !start ? "primary" : "plain"}
                        onClick={() => app.go(GO[need.button.action.kind] ?? "overview")}
                      >
                        {SHORT[need.button.action.kind] ?? need.button.label}
                        <span className="sr-only">: {need.text}</span>
                      </Button>
                    }
                  />
                ))}
              </Rows>
            </div>
          )}

          <UpdateNotice />

          <DeviceLine />

          {vm.vaults.length === 0 ? null : (
            <Section title="Vaults">
              <Rows label="Vaults">
                {vm.vaults.slice(0, 5).map((v) => (
                  <Row
                    key={v.id}
                    icon="folder"
                    title={v.name}
                    sub={v.text}
                    end={<Badge {...v.badge} />}
                    open={() => app.go("vaults", v.id)}
                  />
                ))}
                {vm.vaults.length <= 5 ? null : (
                  <Row title={`All ${vm.vaults.length} vaults`} open={() => app.go("vaults")} />
                )}
              </Rows>
            </Section>
          )}

          <Section title="Server">
            <Rows label="Server">
              <Row
                icon="activity"
                title="Health and backup"
                sub={vm.quiet ? "Every check is fine." : "A check needs attention."}
                end={
                  <WordBadge
                    badge={
                      vm.quiet
                        ? { tone: "good", icon: "circle-check", word: "OK" }
                        : { tone: "attention", icon: "triangle-alert", word: "Needs attention" }
                    }
                  />
                }
                open={() => app.go("health")}
              />
            </Rows>
          </Section>
        </div>
        <Activity />
      </div>
      <AddDevice open={adding} onClose={() => setAdding(false)} />
      <AddVault open={vault} onClose={() => setVault(false)} />
    </>
  );
}
