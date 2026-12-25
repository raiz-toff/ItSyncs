import type { ButtonVm } from "@obsidockd/ui";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { Icon } from "./icon.js";

const look = cva(
  [
    "relative inline-flex min-h-target min-w-target items-center justify-center gap-2 rounded-sm text-base select-none",
    "transition-[transform,opacity] duration-150 ease-ui motion-safe:active:scale-[0.985]",
    "aria-disabled:cursor-not-allowed aria-disabled:active:scale-100",
  ],
  {
    variants: {
      variant: {
        primary:
          "border border-transparent bg-primary px-4 font-semibold text-primary-foreground shadow-lift hover:bg-primary-hover active:bg-primary-pressed aria-disabled:border-input aria-disabled:bg-muted aria-disabled:text-muted-foreground",
        plain:
          "border border-input bg-card px-4 font-medium text-foreground shadow-lift hover:bg-hover active:bg-muted aria-disabled:border-dashed aria-disabled:bg-card aria-disabled:text-muted-foreground",
        destructive:
          "border border-transparent bg-destructive px-4 font-semibold text-destructive-foreground shadow-lift hover:opacity-95 aria-disabled:border-input aria-disabled:bg-muted aria-disabled:text-muted-foreground",
        removes:
          "border border-stopped-border bg-card px-4 font-medium text-stopped shadow-lift hover:bg-stopped-soft aria-disabled:border-dashed aria-disabled:text-muted-foreground",
        quiet: "border border-transparent px-3 font-medium text-link hover:bg-hover",
        icon: "border border-transparent text-muted-foreground hover:bg-hover hover:text-foreground",
      },
    },
    defaultVariants: { variant: "plain" },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof look>["variant"]>;

interface Props extends Omit<ComponentProps<"button">, "disabled"> {
  readonly variant?: ButtonVariant;
  readonly asChild?: boolean;
  /** Why it does nothing now. The button stays in the tab order and reads its reason. */
  readonly off?: string | null;
  /**
   * What it is doing now, such as "Restoring…". The words and a turning mark stand in the button
   * until it is done, and a second press does nothing.
   */
  readonly busy?: string | null;
}

export function Button({
  className,
  variant = "plain",
  asChild = false,
  off = null,
  busy = null,
  onClick,
  children,
  ...rest
}: Props): ReactNode {
  const As = asChild ? Slot.Root : "button";
  return (
    <As
      type={asChild ? undefined : "button"}
      data-slot="button"
      data-variant={variant}
      className={cn(look({ variant }), className)}
      aria-disabled={off === null && busy === null ? undefined : true}
      aria-busy={busy === null ? undefined : true}
      data-busy={busy === null ? undefined : ""}
      title={busy === null ? (off ?? undefined) : undefined}
      onClick={off === null && busy === null ? onClick : (e) => e.preventDefault()}
      {...rest}
    >
      {asChild ? (
        children
      ) : busy !== null ? (
        <>
          <Icon name="refresh-cw" size="small" className="animate-turn" />
          <span>{busy}</span>
        </>
      ) : off === null ? (
        children
      ) : (
        <>
          {children}
          <span className="sr-only"> {off}</span>
        </>
      )}
    </As>
  );
}

export function variantOf(style: ButtonVm["style"]): ButtonVariant {
  return style === "main"
    ? "primary"
    : style === "danger"
      ? "destructive"
      : style === "link"
        ? "quiet"
        : "plain";
}
