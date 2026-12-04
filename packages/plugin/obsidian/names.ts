/**
 * Holds the names `@obsidockd/obsidian-host` uses against Obsidian's published types. Nothing here
 * runs. A name that Obsidian does not have makes one of these lists hold it, and the build fails.
 */
import type {
  ButtonComponent,
  ItemView,
  Menu,
  MenuItem,
  Modal,
  Notice,
  ObsidianApi,
  Plugin,
  Scope,
  Setting,
  SuggestModal,
  TextComponent,
  ToggleComponent,
} from "@obsidockd/obsidian-host";
import type * as obsidian from "obsidian";

type Unknown<Ours, Theirs> = Exclude<keyof Ours, keyof Theirs>;
type None<T extends never> = T;

export type Checked = [
  None<Unknown<ObsidianApi, typeof obsidian>>,
  None<Unknown<Setting, obsidian.Setting>>,
  None<Unknown<ButtonComponent, obsidian.ButtonComponent>>,
  None<Unknown<ToggleComponent, obsidian.ToggleComponent>>,
  None<Unknown<TextComponent, obsidian.TextComponent>>,
  None<Unknown<Modal, obsidian.Modal>>,
  None<Unknown<Notice, obsidian.Notice>>,
  None<Unknown<Menu, obsidian.Menu>>,
  None<Unknown<MenuItem, obsidian.MenuItem>>,
  None<Unknown<SuggestModal, obsidian.SuggestModal<string>>>,
  // These two are protected there, and a view of a plugin overrides them.
  None<Exclude<Unknown<ItemView, obsidian.ItemView>, "onOpen" | "onClose">>,
  None<Unknown<Scope, obsidian.Scope>>,
  None<Unknown<Plugin, obsidian.Plugin>>,
  None<Unknown<ObsidianApi["Platform"], typeof obsidian.Platform>>,
];
