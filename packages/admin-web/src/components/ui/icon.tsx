import type { IconName } from "@obsidockd/ui";
import {
  Activity,
  Archive,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Check,
  ChevronRight,
  CircleArrowUp,
  CircleCheck,
  CirclePause,
  Cloud,
  CloudOff,
  Ellipsis,
  File,
  FilePlus,
  FileQuestionMark,
  Files,
  FileWarning,
  FileX,
  Folder,
  FolderMinus,
  GitMerge,
  HardDrive,
  History,
  Info,
  Keyboard,
  Laptop,
  LayoutDashboard,
  Link,
  type LucideIcon,
  Monitor,
  OctagonX,
  Pencil,
  RefreshCw,
  ScanSearch,
  Search,
  Server,
  Settings,
  Smartphone,
  Tablet,
  Trash2,
  TriangleAlert,
  Undo2,
  Unlink,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";

const ICONS: Readonly<Record<IconName, LucideIcon>> = {
  activity: Activity,
  archive: Archive,
  "arrow-down": ArrowDown,
  "arrow-right-left": ArrowRightLeft,
  "arrow-up": ArrowUp,
  check: Check,
  "chevron-right": ChevronRight,
  "circle-arrow-up": CircleArrowUp,
  "circle-check": CircleCheck,
  "circle-pause": CirclePause,
  cloud: Cloud,
  "cloud-off": CloudOff,
  ellipsis: Ellipsis,
  file: File,
  "file-plus": FilePlus,
  "file-question": FileQuestionMark,
  "file-warning": FileWarning,
  "file-x": FileX,
  files: Files,
  folder: Folder,
  "folder-minus": FolderMinus,
  "git-merge": GitMerge,
  "hard-drive": HardDrive,
  history: History,
  info: Info,
  keyboard: Keyboard,
  laptop: Laptop,
  "layout-dashboard": LayoutDashboard,
  link: Link,
  monitor: Monitor,
  "octagon-x": OctagonX,
  pencil: Pencil,
  "refresh-cw": RefreshCw,
  "scan-search": ScanSearch,
  search: Search,
  server: Server,
  settings: Settings,
  smartphone: Smartphone,
  tablet: Tablet,
  "trash-2": Trash2,
  "triangle-alert": TriangleAlert,
  "undo-2": Undo2,
  unlink: Unlink,
  x: X,
};

const SIZE = {
  tiny: "size-[12px]",
  small: "size-[16px]",
  normal: "size-icon",
  large: "size-[32px]",
} as const;

/** An icon beside words. Screen readers read the words. */
export function Icon({
  name,
  size = "normal",
  className,
}: {
  readonly name: IconName;
  readonly size?: "tiny" | "small" | "normal" | "large";
  readonly className?: string;
}): ReactNode {
  const As = ICONS[name];
  return <As aria-hidden="true" data-icon={name} className={cn(SIZE[size], className)} />;
}

/** Points where reading goes: to the right, or to the left in a language read from the right. */
export function Chevron({ className }: { readonly className?: string }): ReactNode {
  return (
    <ChevronRight
      aria-hidden="true"
      className={cn("size-icon text-subtle rtl:-scale-x-100", className)}
    />
  );
}
