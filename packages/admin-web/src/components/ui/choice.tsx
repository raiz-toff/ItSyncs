import { Checkbox as Box, RadioGroup, Slider as Slide, Switch as Sw } from "radix-ui";
import { type ReactNode, useId } from "react";
import { cn } from "../../lib/cn.js";
import { Icon } from "./icon.js";

/** A checkbox and its label; the full row height is pressable. */
export function CheckRow({
  checked,
  onChecked,
  children,
  className,
}: {
  readonly checked: boolean | "indeterminate";
  readonly onChecked: (checked: boolean) => void;
  readonly children: ReactNode;
  readonly className?: string;
}): ReactNode {
  const id = useId();
  return (
    <div className={cn("flex min-h-target items-center px-4", className)}>
      <Box.Root
        id={id}
        checked={checked}
        onCheckedChange={(c) => onChecked(c === true)}
        className="flex size-icon flex-none items-center justify-center rounded-xs border border-input bg-card text-primary-foreground shadow-lift data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary"
      >
        <Box.Indicator>
          {checked === "indeterminate" ? (
            <span className="block h-[2px] w-[10px] bg-primary-foreground" />
          ) : (
            <Icon name="check" size="small" />
          )}
        </Box.Indicator>
      </Box.Root>
      <label
        htmlFor={id}
        className="flex min-h-target min-w-0 flex-1 cursor-pointer items-center ps-3"
      >
        {children}
      </label>
    </div>
  );
}

export function SwitchRow({
  label,
  help = null,
  checked,
  onChecked,
}: {
  readonly label: string;
  readonly help?: string | null;
  readonly checked: boolean;
  readonly onChecked: (checked: boolean) => void;
}): ReactNode {
  const id = useId();
  return (
    <div className="flex items-center gap-4 px-4 py-row">
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
        <span className="block font-medium">{label}</span>
        {help === null ? null : (
          <span className="measure block text-sm text-muted-foreground">{help}</span>
        )}
      </label>
      <Sw.Root
        id={id}
        checked={checked}
        onCheckedChange={onChecked}
        data-row-action=""
        className="group flex min-h-target w-[52px] flex-none items-center justify-center"
      >
        <span className="flex h-[28px] w-[48px] items-center rounded-full border border-input bg-muted p-1 group-data-[state=checked]:border-primary group-data-[state=checked]:bg-primary">
          <Sw.Thumb className="block size-[18px] rounded-full bg-input transition-transform duration-150 ease-ui data-[state=checked]:translate-x-[20px] data-[state=checked]:bg-primary-foreground rtl:data-[state=checked]:-translate-x-[20px]" />
        </span>
      </Sw.Root>
    </div>
  );
}

/** Segmented single-select control with recessed track and elevated active pill. */
export function Segments<T extends string>({
  label,
  value,
  options,
  onValue,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly onValue: (value: T) => void;
}): ReactNode {
  return (
    <RadioGroup.Root
      aria-label={label}
      value={value}
      onValueChange={(v) => onValue(v as T)}
      className="grid auto-cols-fr grid-flow-col gap-1 rounded-md border border-border bg-muted p-1"
    >
      {options.map((o) => (
        <RadioGroup.Item
          key={o.value}
          value={o.value}
          className="flex min-h-target min-w-target items-center justify-center rounded-sm border border-transparent px-2 text-sm font-medium text-muted-foreground hover:text-foreground data-[state=checked]:border-border data-[state=checked]:bg-card data-[state=checked]:font-semibold data-[state=checked]:text-foreground data-[state=checked]:shadow-lift"
        >
          {o.label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export function Slider({
  label,
  value,
  values,
  text,
  onValue,
}: {
  readonly label: string;
  readonly value: number;
  readonly values: readonly number[];
  readonly text: string;
  onValue: (value: number) => void;
}): ReactNode {
  return (
    <Slide.Root
      value={[value]}
      min={values[0] ?? 0}
      max={values.at(-1) ?? 0}
      step={(values[1] ?? 1) - (values[0] ?? 0)}
      onValueChange={([v]) => (v === undefined ? undefined : onValue(v))}
      className="relative flex min-h-target w-full touch-none items-center select-none"
    >
      <Slide.Track className="relative h-[4px] flex-1 rounded-full bg-input">
        <Slide.Range className="absolute h-full rounded-full bg-primary" />
      </Slide.Track>
      <Slide.Thumb
        aria-label={label}
        aria-valuetext={text}
        className="relative block size-[20px] rounded-full border border-input bg-card shadow-lift after:absolute after:-inset-[12px] after:rounded-full after:content-['']"
      />
    </Slide.Root>
  );
}

export { RadioGroup };
