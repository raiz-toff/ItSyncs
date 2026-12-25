import { DropdownMenu } from "radix-ui";
import { type ReactNode, useRef } from "react";
import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";
import { Icon } from "./icon.js";

export interface MenuItem {
  readonly label: string;
  readonly run: () => void;
  readonly off?: string | null;
  /** Separated from safe actions and opens a confirmation dialog. */
  readonly removes?: boolean;
}

/** Row overflow actions menu, anchored consistently in the trailing action column. */
export function RowMenu({
  label,
  items,
}: {
  readonly label: string;
  readonly items: readonly MenuItem[];
}): ReactNode {
  const item =
    "flex min-h-target cursor-pointer items-center rounded-sm px-3 text-sm font-medium outline-none data-[highlighted]:bg-hover data-[disabled]:text-muted-foreground";
  const chosen = useRef<(() => void) | null>(null);
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <Button variant="icon" data-row-action="">
          <Icon name="ellipsis" />
          <span className="sr-only">{label}</span>
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          onCloseAutoFocus={() => {
            const run = chosen.current;
            chosen.current = null;
            if (run !== null) setTimeout(run, 0);
          }}
          className="z-30 min-w-[208px] rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-float data-[state=open]:animate-pop"
        >
          {items.map((i) => (
            <div key={i.label}>
              {i.removes === true ? (
                <DropdownMenu.Separator className="my-4 h-px bg-border" />
              ) : null}
              <DropdownMenu.Item
                className={cn(
                  item,
                  i.removes === true ? "text-stopped data-[highlighted]:bg-stopped-soft" : "",
                )}
                onSelect={() => {
                  chosen.current = i.run;
                }}
                data-removes={i.removes}
              >
                {i.label}
              </DropdownMenu.Item>
            </div>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
