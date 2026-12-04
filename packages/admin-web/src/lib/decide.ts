/**
 * What waits for a decision, counted as a person decides it: one request of one device is one
 * decision, however many files it names, and so is one kind of change on the disk.
 */
import {
  type DeleteGroupVm,
  decisionsModel,
  type FindingVm,
  type ServerFacts,
} from "@obsidockd/ui-admin";

export interface Kind {
  readonly key: string;
  readonly first: FindingVm;
  readonly list: readonly FindingVm[];
}

export function kindsOf(list: readonly FindingVm[]): readonly Kind[] {
  const kinds = new Map<string, FindingVm[]>();
  for (const f of list) {
    const key = `${f.state} ${f.title}`;
    const same = kinds.get(key);
    if (same === undefined) kinds.set(key, [f]);
    else same.push(f);
  }
  return [...kinds].map(([key, all]) => ({ key, first: all[0] as FindingVm, list: all }));
}

export interface Waiting {
  /** The one that names the most files first: it is what the owner was told about. */
  readonly deletes: readonly DeleteGroupVm[];
  readonly disk: readonly Kind[];
  readonly files: number;
  readonly diskFiles: number;
  readonly total: number;
}

export function decisionsOf(server: ServerFacts): Waiting {
  const vm = decisionsModel(server);
  const deletes = [...vm.waiting].sort((a, b) => b.files.length - a.files.length);
  const disk = kindsOf(vm.heldFindings);
  return {
    deletes,
    disk,
    files: deletes.reduce((n, g) => n + g.files.length, 0),
    diskFiles: vm.heldFindings.length,
    total: deletes.length + disk.length,
  };
}
