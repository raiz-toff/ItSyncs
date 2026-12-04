/** The parts every screen is made of: the head of a page, panels, rows, states and times. */
import type { BadgeVm, IconName, StateText, TimeText, Tone } from "@obsidockd/ui";
import type { ReactNode } from "react";
import { cn } from "../lib/cn.js";
import { TONE_TEXT } from "./ui/badge.js";
import { Skeleton } from "./ui/feedback.js";
import { Chevron, Icon } from "./ui/icon.js";

export function PageHead({
  title,
  lead = null,
  action = null,
}: {
  readonly title: string;
  readonly lead?: string | null;
  readonly action?: ReactNode;
}): ReactNode {
  return (
    <div data-head="" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-4">
      <div className="min-w-0">
        <h1 tabIndex={-1} className="measure text-xl font-bold tracking-tight outline-none">
          {title}
        </h1>
        {lead === null ? null : <p className="measure pt-1 text-muted-foreground">{lead}</p>}
      </div>
      {action}
    </div>
  );
}

export function Section({
  title,
  action = null,
  children,
}: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <section aria-label={title} className="section">
      <div className="flex min-h-target flex-wrap items-center justify-between gap-x-4 pb-1">
        <h2 className="text-md font-bold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Panel({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}): ReactNode {
  return (
    <div data-panel="" className={cn("rounded-md border border-border bg-card", className)}>
      {children}
    </div>
  );
}

export function Rows({
  children,
  label,
}: {
  readonly children: ReactNode;
  readonly label: string;
}): ReactNode {
  return (
    <ul aria-label={label} data-panel="" className="rows rounded-md border border-border bg-card">
      {children}
    </ul>
  );
}

const LINE = "grid min-h-target items-center gap-x-3 px-4 py-row";

/**
 * One line for one thing: what it is, one short reason, what stands at its end, and at most one
 * action, which is always in the last column.
 */
export function Row({
  icon = null,
  iconTone = "quiet",
  title,
  sub = null,
  end = null,
  action = null,
  open = null,
  openLabel,
  as: As = "li",
}: {
  readonly icon?: IconName | null;
  readonly iconTone?: Tone;
  readonly title: ReactNode;
  readonly sub?: ReactNode;
  readonly end?: ReactNode;
  readonly action?: ReactNode;
  /** The whole line opens something. */
  readonly open?: (() => void) | null;
  readonly openLabel?: string;
  /** Inside a list that has its own items. */
  readonly as?: "li" | "div";
}): ReactNode {
  const words = (
    <>
      {icon === null ? null : <Icon name={icon} className={TONE_TEXT[iconTone]} />}
      <span className="block min-w-0">
        <span className="measure block font-medium">{title}</span>
        {sub === null ? null : (
          <span className="measure block text-sm text-muted-foreground">{sub}</span>
        )}
      </span>
    </>
  );
  const tail =
    end === null ? null : (
      <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground max-sm:col-start-(--words) max-sm:row-start-2 sm:justify-end sm:text-end">
        {end}
      </span>
    );
  const columns = cn(
    icon === null
      ? "grid-cols-[minmax(0,1fr)_auto] [--words:1] sm:grid-cols-[minmax(0,1fr)_auto_auto]"
      : "grid-cols-[auto_minmax(0,1fr)_auto] [--words:2] sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]",
  );
  if (open !== null) {
    return (
      <As>
        <button
          type="button"
          data-row=""
          aria-label={openLabel}
          onClick={open}
          className={cn(LINE, columns, "w-full text-start hover:bg-accent")}
        >
          {words}
          {tail}
          <span data-row-action="" className="col-start-[-2] flex justify-end max-sm:row-start-1">
            <Chevron />
          </span>
        </button>
      </As>
    );
  }
  return (
    <As className={cn(LINE, columns)} data-row="" tabIndex={-1}>
      {words}
      {tail}
      {action === null ? null : (
        <span data-row-action="" className="col-start-[-2] grid min-w-[92px] max-sm:row-start-1">
          {action}
        </span>
      )}
    </As>
  );
}

export function Time({ time }: { readonly time: TimeText | null }): ReactNode {
  return time === null ? (
    <span>Never</span>
  ) : (
    <time dateTime={time.iso} title={time.exact} className="whitespace-nowrap">
      {time.shown}
      {time.shown === time.exact ? null : <span className="sr-only">, {time.exact}</span>}
    </time>
  );
}

/** A path: the folder stands back, the name does not. The whole of it can be read and copied. */
export function Path({ path }: { readonly path: string }): ReactNode {
  const at = path.lastIndexOf("/") + 1;
  return (
    <span className="font-mono text-sm font-normal break-words" dir="ltr">
      <span className="text-muted-foreground">{path.slice(0, at)}</span>
      <span>{path.slice(at)}</span>
    </span>
  );
}

/** What happened, what is kept, what to do. Always in this order, and never a part alone. */
export function StateWords({ text }: { readonly text: StateText }): ReactNode {
  return (
    <div className="measure grid gap-2">
      <p>{text.what}</p>
      <p className="text-muted-foreground">{text.safe}</p>
      <p className="text-muted-foreground">{text.todo}</p>
    </div>
  );
}

/** A thing the address names that is not there: what that means, and the way back. */
export function NotFound({
  what,
  back,
  href,
}: {
  readonly what: string;
  readonly back: string;
  readonly href: string;
}): ReactNode {
  return (
    <div
      role="status"
      data-panel=""
      className="grid justify-items-start gap-4 rounded-md border border-dashed border-input px-4 py-8"
    >
      <div className="measure grid gap-2">
        <p className="font-medium">{what}</p>
        <p className="text-muted-foreground">Nothing was changed.</p>
      </div>
      <a
        href={href}
        className="inline-flex min-h-target items-center gap-1 rounded-sm border border-input bg-card px-4 font-medium hover:bg-accent"
      >
        {back}
      </a>
    </div>
  );
}

/**
 * Raw codes, file names and commands, for whoever helps with a problem. Closed until it is asked
 * for, and always under the same heading. Nothing here is needed to use the page.
 */
export function Details({ lines }: { readonly lines: readonly string[] }): ReactNode {
  return (
    <details className="group rounded-sm border border-border">
      <summary className="flex min-h-target cursor-pointer list-none items-center gap-2 px-3 text-sm font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
        <Chevron className="group-open:rotate-90" />
        Details for support
      </summary>
      <ul className="grid gap-2 border-t border-border px-3 py-3">
        {lines.map((line) => (
          <li key={line} className="measure font-mono text-sm break-words" dir="ltr" translate="no">
            {line}
          </li>
        ))}
      </ul>
    </details>
  );
}
export function Empty({
  text,
  action = null,
}: {
  readonly text: string;
  readonly action?: ReactNode;
}): ReactNode {
  return (
    <div
      data-panel=""
      className="grid justify-items-start gap-4 rounded-md border border-dashed border-input px-4 py-8"
    >
      <p className="measure text-muted-foreground">{text}</p>
      {action}
    </div>
  );
}

export function Problem({
  text,
  action = null,
}: {
  readonly text: StateText;
  readonly action?: ReactNode;
}): ReactNode {
  return (
    <div
      role="alert"
      data-panel=""
      className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-4 rounded-md border border-attention-border bg-card p-4"
    >
      <Icon name="triangle-alert" className="text-attention" />
      <div className="measure grid gap-2">
        <p className="font-medium">{text.what}</p>
        <p className="text-muted-foreground">{text.safe}</p>
        <p className="text-muted-foreground">{text.todo}</p>
      </div>
      {action === null ? null : <div className="col-start-2">{action}</div>}
    </div>
  );
}

export function KeyValues({
  rows,
}: {
  readonly rows: readonly (readonly [string, ReactNode])[];
}): ReactNode {
  return (
    <dl className="rows">
      {rows.map(([name, value]) => (
        <div key={name} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="min-w-0 tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function WordBadge({ badge }: { readonly badge: BadgeVm }): ReactNode {
  return (
    <span className={cn("inline-flex items-center gap-1 font-medium", TONE_TEXT[badge.tone])}>
      <Icon name={badge.icon} size="small" />
      <span className="sr-only">Status: </span>
      {badge.word}
    </span>
  );
}

/** The shape of a list that is loading. Its first line says in words what is loading. */
export function ListSkeleton({
  label,
  rows = 4,
}: {
  readonly label: string;
  readonly rows?: number;
}): ReactNode {
  return (
    <div role="status" data-panel="" className="rows rounded-md border border-border bg-card">
      <div className="flex min-h-target items-center gap-3 px-4 py-row text-muted-foreground">
        <Icon name="refresh-cw" className="animate-turn" />
        <span className="flex min-h-[32px] items-center">{label}</span>
      </div>
      {Array.from({ length: Math.max(0, rows - 1) }, (_, i) => `row-${i}`).map((key) => (
        <div key={key} className="flex min-h-target items-center gap-3 px-4 py-row">
          <Skeleton className="size-icon" />
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-[12px] w-[40%]" />
            <Skeleton className="h-[12px] w-[64%]" />
          </div>
        </div>
      ))}
    </div>
  );
}
