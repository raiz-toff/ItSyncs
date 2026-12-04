/** `VaultIo` over Obsidian's real vault, one call to one call, with the guard in front. */
import type { IoAdapter, IoFile, IoTextView, VaultIo } from "@obsidockd/plugin-host";
import type {
  AbstractFileLike,
  EventRefLike,
  FileLike,
  ObsidianClasses,
  TextViewLike,
  VaultLike,
  WorkspaceLike,
} from "./api.js";
import { GUARD_RENEWS_MS, type VaultGate } from "./guard.js";

export interface ObsidianVaultIoOptions {
  readonly vault: VaultLike;
  readonly workspace: WorkspaceLike;
  readonly classes: ObsidianClasses;
  /** `Vault.process`. */
  changeText(file: FileLike, change: (text: string) => string): Promise<unknown>;
  readonly guard: Pick<VaultGate, "fresh">;
}

/** An `ArrayBuffer` of exactly these bytes. */
export function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = bytes;
  return buffer.slice(byteOffset, byteOffset + byteLength) as ArrayBuffer;
}

export function obsidianVaultIo(options: ObsidianVaultIoOptions): VaultIo {
  const { vault, workspace, classes, guard } = options;
  const { adapter } = vault;

  const isFile = (file: AbstractFileLike): file is FileLike => file instanceof classes.TFile;
  const mtimeOf = (file: AbstractFileLike): number => (isFile(file) ? file.stat.mtime : 0);
  const isFolder = (file: AbstractFileLike): boolean => file instanceof classes.TFolder;
  const must = (path: string): FileLike => {
    const file = vault.getFileByPath(path);
    if (file === null) throw new Error("no file at the path");
    return file;
  };
  const shown = ({ path, stat }: FileLike): IoFile => ({ path, stat });

  const viewOf = (view: TextViewLike): IoTextView => {
    if (view instanceof classes.MarkdownView) {
      return {
        mode: view.getMode() === "source" ? "source" : "reading",
        getValue: () => view.editor.getValue(),
        setValue: (text) => view.editor.setValue(text),
        save: () => view.save(),
      };
    }
    // A canvas, or another plugin's view of text: it has no editor, so it counts as not editable.
    return {
      mode: "reading",
      getValue: () => view.getViewData(),
      setValue: (text) => view.setViewData(text, false),
      save: () => view.save(),
    };
  };

  const io: IoAdapter = {
    exists: (path, sensitive) => adapter.exists(path, sensitive),
    stat: (path) => adapter.stat(path),
    list: (folder) => adapter.list(folder),
    readBinary: async (path) => {
      const asked = guard.fresh(GUARD_RENEWS_MS);
      if (asked !== null) await asked;
      return new Uint8Array(await adapter.readBinary(path));
    },
    writeBinary: async (path, bytes) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await adapter.writeBinary(path, bufferOf(bytes));
    },
    rename: async (path, toPath) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await adapter.rename(path, toPath);
    },
    remove: async (path) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await adapter.remove(path);
    },
    mkdir: async (path) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await adapter.mkdir(path);
    },
    trash: async (path, system) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      if (system && (await adapter.trashSystem(path))) return;
      await adapter.trashLocal(path);
    },
  };

  return {
    adapter: io,
    getFiles: () => vault.getFiles().map(shown),
    getFile: (path) => {
      const file = vault.getFileByPath(path);
      return file === null ? null : shown(file);
    },
    getFolders: () =>
      vault
        .getAllLoadedFiles()
        .filter((file) => file instanceof classes.TFolder && !file.isRoot())
        .map((folder) => folder.path),
    readBinary: async (path) => {
      const asked = guard.fresh(GUARD_RENEWS_MS);
      if (asked !== null) await asked;
      return new Uint8Array(await vault.readBinary(must(path)));
    },
    processText: async (path, change) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await options.changeText(must(path), change);
    },
    createBinary: async (path, bytes) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await vault.createBinary(path, bufferOf(bytes));
    },
    createFolder: async (path) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await vault.createFolder(path);
    },
    rename: async (path, toPath) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await vault.rename(must(path), toPath);
    },
    trash: async (path, system) => {
      const asked = guard.fresh();
      if (asked !== null) await asked;
      await vault.trash(must(path), system);
    },
    openViews: (path) => {
      const views: IoTextView[] = [];
      workspace.iterateAllLeaves(({ view }) => {
        if (!(view instanceof classes.TextFileView) || view.file?.path !== path) return;
        views.push(viewOf(view));
      });
      return views;
    },
    subscribe: (listener) => {
      const plain = (kind: "create" | "modify" | "delete") => (file: AbstractFileLike) =>
        listener({ kind, path: file.path, folder: isFolder(file), mtime: mtimeOf(file) });
      const refs: EventRefLike[] = [
        vault.on("create", plain("create")),
        vault.on("modify", plain("modify")),
        vault.on("delete", plain("delete")),
        vault.on("rename", (file, oldPath) =>
          listener({
            kind: "rename",
            path: oldPath,
            toPath: file.path,
            folder: isFolder(file),
            mtime: mtimeOf(file),
          }),
        ),
      ];
      return () => {
        for (const ref of refs) vault.offref(ref);
      };
    },
  };
}
