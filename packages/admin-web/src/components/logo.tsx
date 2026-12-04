import type { ReactNode } from "react";
import { cn } from "../lib/cn.js";
import { LOGO_MONO, LOGO_OWN } from "./logo-paths.js";

const FILL = [
  "fill-(--logo-a)",
  "fill-(--logo-a-shade)",
  "fill-(--logo-a-rim)",
  "fill-(--logo-edge)",
  "fill-(--logo-b)",
  "fill-(--logo-b-shade)",
  "fill-(--logo-b-rim)",
] as const;

/**
 * The mark: two bands that close into one loop. It has its own colours in every colour set, light or
 * dark by the background, and one colour where the set asks for it. Its words stand beside it.
 */
export function Logo({
  className,
  joining = false,
}: {
  readonly className?: string;
  readonly joining?: boolean;
}): ReactNode {
  const band = (side: "a" | "b", from: number, to: number): ReactNode => (
    <g className={joining ? (side === "a" ? "animate-band-a" : "animate-band-b") : ""}>
      {LOGO_OWN.slice(from, to).map((d, i) => (
        <path key={FILL[from + i]} className={FILL[from + i] ?? ""} d={d} />
      ))}
    </g>
  );
  return (
    <svg
      viewBox="0 0 512 512"
      aria-hidden="true"
      focusable="false"
      data-logo=""
      className={cn("overflow-visible", className)}
    >
      <g className="logo-own">
        {band("a", 0, 4)}
        {band("b", 4, 7)}
      </g>
      <g className="logo-mono" fill="currentColor">
        {LOGO_MONO.map((d, i) => (
          <path
            key={d.slice(0, 12)}
            d={d}
            className={joining ? (i === 0 ? "animate-band-a" : "animate-band-b") : ""}
          />
        ))}
      </g>
    </svg>
  );
}
