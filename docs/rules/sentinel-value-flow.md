# `GG-DATAFLOW-SENTINEL-001` — Sentinel Value Flow Through Storage and Control-Flow Branches

## Overview

Extends GasGuard's Solidity semantic model (`rules/security/lib/solidity-sentinel-flow.ts`) and security detector pipeline (`rules/security/dataflow/detect-sentinel-value-flow.ts`) to track sentinel values across storage slots, control-flow branches, modifiers, inherited contracts, and library helpers.

## Tracked Sentinels

- `address(0)` / `0x000...000` (`zero-address`)
- `0` / `uint256(0)` / `int256(0)` (`zero-number`)
- `bytes32(0)` (`zero-bytes32`)
- `type(uintN).max` / `0xff...ff` / `~uint256(0)` (`max-uint`)
- `type(intN).min` (`min-int`)
- `delete var` (`deleted-default` or typed zero sentinel)
- Named sentinel constants (`SENTINEL*`, `ZERO_ADDRESS`, `UNSET*`, `NONE*`, `MAX_UINT*`)

## Abstract Domain & Branch Semantics

Values are tracked in a five-point lattice:

- `uninitialized` — default zero value
- `definite-sentinel` — provably equals a sentinel value
- `maybe-sentinel` — branch merge joining a sentinel branch with a non-sentinel branch
- `non-sentinel` — provably guarded (`require(x != sentinel)`, `if (x == sentinel) revert`, modifier/library guard) or assigned a non-sentinel value
- `unknown` — obscured by inline `assembly`, unresolved external calls, virtual dispatch, or unresolved inherited bases

## Bounded Analysis & Limitations

- Resource bounds (`maxFiles`, `maxTotalChars`, `maxBranchDepth`, `maxCallDepth`, `maxStatementsPerFunction`) prevent pathological blowup and emit `analysis-budget-exhausted` diagnostics instead of crashing or silently succeeding.
- Unresolved dynamic boundaries (inline assembly, external call return values, overridden virtual helpers, or missing base contracts) downgrade confidence to `low` and are explicitly recorded in `limitations`.
- Non-explicit uninitialized storage reads without an explicit sentinel write are skipped to avoid false positives on proxy/initializer-configured contracts.
