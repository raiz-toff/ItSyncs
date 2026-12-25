import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "../../lib/cn.js";
import { Icon } from "./icon.js";

const BOX =
  "min-h-target w-full min-w-0 rounded-sm border border-input bg-card px-3 text-base text-foreground shadow-lift placeholder:text-subtle";

export function Input({ className, ...rest }: ComponentProps<"input">): ReactNode {
  return <input data-slot="input" className={cn(BOX, className)} {...rest} />;
}

interface FieldProps extends Omit<ComponentProps<"input">, "id"> {
  readonly label: string;
  readonly help?: string | null;
  readonly problem?: string | null;
  readonly code?: boolean;
}

export function Field({
  label,
  help = null,
  problem = null,
  code = false,
  className,
  required,
  ...rest
}: FieldProps): ReactNode {
  const id = useId();
  const described = [
    problem === null ? null : `${id}-problem`,
    help === null ? null : `${id}-help`,
  ].filter((x) => x !== null);
  return (
    <div className={cn("grid gap-1", className)}>
      <label htmlFor={id} className="text-sm font-semibold text-foreground">
        {label}
        {required === true ? (
          <span className="font-normal text-muted-foreground"> (required)</span>
        ) : null}
      </label>
      <Input
        id={id}
        required={required}
        aria-invalid={problem === null ? undefined : true}
        aria-describedby={described.length === 0 ? undefined : described.join(" ")}
        className={code ? "font-mono tracking-wide" : ""}
        autoCapitalize={code ? "characters" : undefined}
        spellCheck={code ? false : undefined}
        {...rest}
      />
      {problem === null ? null : (
        <p
          id={`${id}-problem`}
          role="alert"
          className="measure flex items-start gap-2 pt-1 text-sm text-stopped"
        >
          <Icon name="triangle-alert" size="small" />
          <span>{problem}</span>
        </p>
      )}
      {help === null ? null : (
        <p id={`${id}-help`} className="measure text-sm text-muted-foreground">
          {help}
        </p>
      )}
    </div>
  );
}

export function SearchField({
  label,
  value,
  onValue,
  ...rest
}: Omit<ComponentProps<"input">, "value"> & {
  readonly label: string;
  readonly value: string;
  readonly onValue: (value: string) => void;
}): ReactNode {
  return (
    <label className="flex min-h-target items-center rounded-sm border border-input bg-card shadow-lift focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring">
      <Icon name="search" size="small" className="ms-3 text-muted-foreground" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onValue(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        className="min-h-target min-w-0 flex-1 border-transparent bg-transparent px-3 text-base outline-none placeholder:text-muted-foreground"
        {...rest}
      />
    </label>
  );
}
