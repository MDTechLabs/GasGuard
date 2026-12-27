# `GG-DATAFLOW-STORAGE-REF-001` — Uninitialized or Dangling Storage References in Complex Assignments

## Overview

Extends GasGuard's Solidity semantic model (`rules/security/lib/solidity-storage-ref.ts`) and security detector pipeline (`rules/security/dataflow/detect-uninitialized-storage-ref.ts`) to detect uninitialized, branch-conditionally initialized, aliased, tuple-skipped, and dangling storage references.

## Tracked Hazards

- **Uninitialized storage pointer writes (`uninitialized-storage-pointer-write`)**: Local `Struct storage ref;` / `T[] storage arr;` (or legacy `<0.5.0` implicit storage struct pointers) written without a dominating initialization.
- **Branch-conditional initialization (`branch-uninitialized-storage-ref`)**: Storage reference initialized on only one arm of an `if`/`else` or inside a loop, leaving it `maybe-uninitialized` after the branch merge.
- **Complex aliasing & tuple destructuring (`uninitialized-storage-alias`)**: Copying/aliasing an uninitialized storage reference (`Struct storage b = a;`) or omitting/propagating an uninitialized storage reference inside a tuple assignment.
- **Uninitialized storage return (`uninitialized-storage-return`)**: Functions declaring `returns (... storage ref)` that reach a `return` or implicit exit without initializing `ref` on all paths.
- **Dangling storage references (`dangling-storage-ref-write`)**: Retaining a storage reference into a dynamic array across `.pop()` or `delete` and mutating it afterward.

## Dynamic Boundaries & Safe Patterns

- Explicit ERC-7201 / Diamond storage slot bindings (`assembly { $.slot := STORAGE_LOCATION }`) transition the reference to `assembly-bound` and are **not** flagged as uninitialized.
- `memory` variables and references initialized across all reachable branches (or via storage-returning internal/library helpers) produce zero findings.
- Unresolved inherited bases, unmodeled inline assembly, or resource-budget exhaustion downgrade confidence to `low` and emit explicit `diagnostics` and `limitations`.
