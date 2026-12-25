/**
 * Sync convergence topology: shows where every device stands relative to the newest change,
 * measured strictly in changes rather than wall-clock time.
 */
import { count } from "@obsidockd/ui";
import { type MooringVm, mooringModel } from "@obsidockd/ui-admin";
import type { ReactNode } from "react";
import { useApp, useFacts } from "../app-state.js";
import { cn } from "../lib/cn.js";
import { Panel } from "./parts.js";
import { TONE_TEXT } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Icon } from "./ui/icon.js";

type Step = MooringVm["steps"][number];

const SHORT: Readonly<Record<Step["id"], string>> = {
  away: "Away",
  thousands: "1,000+",
  hundreds: "100+",
  tens: "10+",
  few: "1+",
  current: "Up to date",
};

function Mark({ boat }: { readonly boat: Step["boats"][number] }): ReactNode {
  const icon =
    boat.tone === "good"
      ? "circle-check"
      : boat.tone === "attention"
        ? "triangle-alert"
        : boat.icon;
  return (
    <span className="flex max-w-full min-w-0 items-center gap-1 text-sm">
      <Icon name={icon} size="small" className={TONE_TEXT[boat.tone]} />
      <span className="min-w-0 truncate font-medium" title={boat.name}>
        {boat.name}
      </span>
    </span>
  );
}

function Place({
  step,
  first,
  last,
}: {
  readonly step: Step;
  readonly first: boolean;
  readonly last: boolean;
}): ReactNode {
  const empty = step.boats.length === 0;
  const line = first ? "border-dashed border-input" : "border-primary";
  return (
    <div
      className={cn(
        "relative grid min-w-0 grid-cols-[16px_minmax(0,1fr)] gap-x-3 pb-4 first:pb-0",
        "@[560px]:flex @[560px]:flex-col @[560px]:justify-end @[560px]:pb-0",
        last ? "@[560px]:items-end @[560px]:text-end" : "",
        empty ? "@max-[560px]:hidden" : "",
      )}
      data-step={step.id}
    >
      <div className="col-start-2 row-start-2 grid max-w-full min-w-0 grid-cols-[minmax(0,1fr)] content-end gap-1 @[560px]:min-h-[88px] @[560px]:pb-3">
        {step.boats.map((boat) => (
          <Mark key={boat.id} boat={boat} />
        ))}
        {step.more === 0 ? null : (
          <span className="text-sm text-muted-foreground">and {count(step.more)} more</span>
        )}
      </div>
      <span
        className={cn(
          "absolute start-[7px] top-[4px] bottom-0 border-s-2 @[560px]:hidden",
          line,
          first ? "@max-[560px]:hidden" : "",
        )}
      />
      <span className="col-start-1 row-start-1 flex h-[24px] items-center @[560px]:relative @[560px]:h-[16px] @[560px]:w-full">
        <span
          className={cn(
            "absolute inset-x-0 hidden border-t-2 @[560px]:block",
            last ? "@[560px]:hidden" : "",
            line,
          )}
        />
        <span
          className={cn(
            "relative block rounded-full border-2",
            last ? "size-[16px] border-primary bg-primary @[560px]:ms-auto" : "bg-card",
            last ? "" : empty ? "size-[8px] border-input" : "size-[16px] border-primary",
          )}
        />
        {last ? (
          <span
            className={cn("absolute start-0 end-[16px] hidden border-t-2 @[560px]:block", line)}
          />
        ) : null}
      </span>
      <span
        className={cn(
          "col-start-2 row-start-1 text-xs tabular-nums @[560px]:pt-2",
          empty ? "text-subtle" : "font-semibold text-foreground",
        )}
      >
        {SHORT[step.id]}
      </span>
    </div>
  );
}

export function DeviceLine(): ReactNode {
  const app = useApp();
  const facts = useFacts();
  const vm = facts.deviceStateKnown ? mooringModel(facts.server) : null;
  if (vm === null) return null;
  return (
    <section aria-labelledby="line-title" className="section">
      <div className="flex min-h-target flex-wrap items-center justify-between gap-x-4 pb-1">
        <h2 id="line-title" className="text-md font-semibold tracking-tight">
          {vm.title}
        </h2>
        <Button variant="quiet" className="-me-3" onClick={() => app.go("devices")}>
          All devices
        </Button>
      </div>
      <Panel className="@container p-4">
        <p className="sr-only">{vm.summary}</p>
        <p aria-hidden="true" className="pb-4 text-xs font-semibold text-subtle">
          Changes behind the newest one
        </p>
        <div
          aria-hidden="true"
          className="flex flex-col-reverse @[560px]:grid @[560px]:grid-cols-6"
        >
          {vm.steps.map((step, i) => (
            <Place key={step.id} step={step} first={i === 0} last={i === vm.steps.length - 1} />
          ))}
        </div>
        {vm.elsewhere === null ? null : (
          <p className="measure pt-3 text-sm text-muted-foreground">{vm.elsewhere}</p>
        )}
      </Panel>
    </section>
  );
}
