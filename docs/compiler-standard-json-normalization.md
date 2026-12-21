# Standard JSON compiler input normalization

Module: `libs/engine/core/standard-json-input.ts` · Tests: `libs/engine/core/standard-json-input.spec.ts` · Schema: `gasguard.standard-json/1`

`normalizeStandardJsonInput(input, { compilerVersion? })` accepts a solc standard JSON input (as a string or a parsed object) and returns a deterministic description of the project for the analyzers.

## What is preserved

- **Source unit identity.** Every source keeps its exact source unit name. Units are sorted by name and given the solc source ID they get from solc (sorted order), so `s:l:f` source map entries map back with `sourceIdMap`.
- **Exact source mapping.** Content is never rewritten. Each unit carries its sha256 content hash, UTF-8 byte length and the UTF-8 byte offset of every line; `byteOffsetToLineColumn` converts a solc byte offset to a line and column, including in files with non-ASCII text.
- **Cross-file references.** Imports are resolved like solc resolves them: relative paths against the importing unit, then the longest matching remapping, honouring remapping contexts. Each import keeps its byte offset, the unit it resolves to and the remapping used, and resolved imports form the `importGraph`.
- **Compiler configuration.** EVM version, optimizer, `viaIR`, remappings (parsed, deduplicated, sorted) and linked libraries are normalized, and summarized by the existing compiler cache key. `outputSelection` does not change analysis and is dropped.

Output is deterministic: key order in the input, duplicated remappings and repeated runs do not change it.

## Compiler versions

The supported range is the one declared by `solc-ast-compat` (0.8.x); fixtures cover 0.8.19 and 0.8.24. Without an explicit `compilerVersion` the highest `pragma solidity` minimum across units is used. Versions outside the range return `SOLC_VERSION_TOO_OLD` / `SOLC_VERSION_TOO_NEW` errors with a remediation, and units whose pragma does not match the compiler get `STDJSON_PRAGMA_MISMATCH`.

## Diagnostics

Malformed or unsupported input never throws. It returns `ok: false` and structured diagnostics (`code`, `severity`, `message`, `remediation`, and the unit and byte offset when known): invalid JSON, non-object input, oversized input, a language other than Solidity, missing sources, `urls`-only sources (files are never fetched), sources without content, and malformed remappings. An import that resolves outside the input is a warning (`STDJSON_UNRESOLVED_IMPORT`), because declarations from it cannot be analyzed.

## Limitations

- `urls` sources are not downloaded and `keccak256` checksums are not verified.
- CLI base paths and include paths are not applied; only solc's virtual file system rules are.
- Pragma ranges are compared on their first version only.

This is a new module: existing rule outputs are unchanged.
