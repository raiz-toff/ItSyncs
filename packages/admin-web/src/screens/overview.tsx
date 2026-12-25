/** Overview: answers immediately — Is my data safe? Is it synced? What do I do? */
import type { Tone } from "@obsidockd/ui";
import { bannerModel, healthModel } from "@obsidockd/ui-admin";
import { type ReactNode, useState } from "react";
import { useApp, useFacts } from "../app-state.js";
import { DeviceLine } from "../components/device-line.js";
import { Panel, Row, Rows, Section, WordBadge } from "../components/parts.js";
import { Badge, TONE_TEXT } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Icon } from "../components/ui/icon.js";
import { UpdateNotice } from "../components/update.js";
import { cn } from "../lib/cn.js";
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

const SHORT: Readonly<Record<string, string>> = {
  "go-decisions": "Review",
  "go-vaults": "Show",
  "go-devices": "Show",
};

const MARK = { good: "circle-check", busy: "refresh-cw", attention: "triangle-alert" } as const;

const WELL: Readonly<Record<Tone, string>> = {
  good: "border-good-border bg-good-soft",
  attention: "border-attention-border bg-attention-soft",
  stopped: "border-stopped-border bg-stopped-soft",
  info: "border-info-border bg-info-soft",
  busy: "border-border bg-muted",
  quiet: "border-border bg-muted",
};

export function Overview(): ReactNode {
  const app = useApp();
  const facts = useFacts();
  const [adding, setAdding] = useState(false);
  const [vault, setVault] = useState(false);
  const vm = healthModel(facts.server);
  const paused = bannerModel(facts.server) !== null;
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
          <Panel className="p-4 sm:p-6">
            <div className="flex items-start gap-4">
              <span
                className={cn(
                  "flex size-[44px] flex-none items-center justify-center rounded-md border",
                  WELL[vm.tone],
                )}
              >
                <Icon
                  name={MARK[vm.tone as keyof typeof MARK] ?? "info"}
                  className={TONE_TEXT[vm.tone]}
                />
              </span>
              <div className="min-w-0">
                <h1
                  tabIndex={-1}
                  className="text-xl font-semibold tracking-tight outline-none sm:text-2xl"
                >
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
          </Panel>

          {needs.length === 0 ? null : (
            <Section title="Needs attention">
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
            </Section>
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
