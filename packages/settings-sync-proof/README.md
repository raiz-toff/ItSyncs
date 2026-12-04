# Settings sync proof

A proof for `specs/009-settings-sync`, not the feature. Two pure functions and their tests:

- `src/settings-merge.mts`: the key-by-key, three-way merge of one JSON settings file (`mergeSettings`), and the check that tells a real change from Obsidian writing the file again (`changedKeys`).
- `src/file-rules.mts`: which file in the settings folder belongs to which category, and whether it is merged key by key, copied whole, or never synced (`fileRule`).
- `samples/`: the shapes of real settings files, with made-up values.

It is a workspace package (MIT, no dependencies). The files keep the `.mts` ending they had before it
was one, so its tests are `dist/test/**/*.test.mjs`. The root `tsc -b` builds it and `npm run test:unit`
runs its tests. The better path is still step 1 of the plan: move the code into `sync-rules`.
