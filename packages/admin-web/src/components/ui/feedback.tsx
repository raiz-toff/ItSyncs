import type { ProgressVm } from "@obsidockd/ui";
import { Progress as Bar } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";

/** Real numbers, and a bar only when the total is known. */
export function Progress({ words, percent }: ProgressVm): ReactNode {
  const value = percent === null ? null : Math.round(percent);
  return (
    <div className="grid gap-2">
      <p className="measure text-muted-foreground tabular-nums">{words}</p>
      {value === null ? null : (
        <Bar.Root
          value={value}
          aria-label={words}
          className="h-[8px] overflow-hidden rounded-sm bg-muted"
        >
          <Bar.Indicator
            className="h-full origin-left bg-primary transition-transform duration-200 ease-ui rtl:origin-right"
            style={{ transform: `scaleX(${value / 100})` }}
          />
        </Bar.Root>
      )}
    </div>
  );
}

/** The shape of what is on its way, with the same height, so nothing moves when it arrives. */
export function Skeleton({ className }: { readonly className?: string }): ReactNode {
  return <div aria-hidden="true" className={cn("rounded-sm bg-muted", className)} />;
}
