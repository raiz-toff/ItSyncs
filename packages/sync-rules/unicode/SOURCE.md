# Unicode data in this package

`src/unicode-tables.ts` is made from the Unicode Character Database, version **17.0.0**, by
`tools/unicode-tables.mjs`. The data files themselves are not kept in this repository.

| File                                           | SHA-256                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `UnicodeData.txt`                              | `2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c` |
| `CaseFolding.txt`                              | `ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183` |
| `CompositionExclusions.txt`                    | `2f239196ef3b5b61db5cc476e9bd80f534d15aa1b74e1be1dea5d042a344c85f` |
| `DerivedCoreProperties.txt`                    | `24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08` |
| `NormalizationTest.txt` (only read by `check`) | `5019ffd530751a741900c849c0e010332f142a3612234639bd200b82138a87db` |

- **Source:** <https://www.unicode.org/Public/17.0.0/ucd/>, downloaded 2026-12-02.
- **Licence:** Unicode License V3 (SPDX `Unicode-3.0`), a permissive licence. Its text is in
  `LICENSE-UNICODE.txt` beside this file, as the licence asks. Copyright © 1991-2026 Unicode, Inc.
- **What is taken:** canonical decompositions and combining classes, the composition exclusions,
  the full case folding (statuses C and F), the property Default_Ignorable_Code_Point, and general
  category M.

## Making the tables again

```
node packages/sync-rules/tools/unicode-tables.mjs make  <folder with the five files>
npm run build
node packages/sync-rules/tools/unicode-tables.mjs check <folder with the five files>
```

`make` stops when a file's SHA-256 is not the one above. `check` runs all 20,034 lines of the
official normalization test, and every other code point, against the built code.

**Never make the tables from another Unicode version on their own.** The keys they produce are
stored on servers and devices. A new version is a new `KEY_RULES.version`, new golden vectors, and
a conversion of all stored keys (specs/004-path-rules, rules 12 and 13).
