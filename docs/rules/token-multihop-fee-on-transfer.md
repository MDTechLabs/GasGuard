# Multi-hop fee-on-transfer assumptions (`GG-TOKEN-FEE-002`)

Detector: `rules/security/tokens/detect-multihop-fee-on-transfer.ts` · Tests: `rules/security/tokens/__tests__/detect-multihop-fee-on-transfer.spec.ts` · Single-hop companion: `GG-TOKEN-FEE-001`

## What it detects

Swap routes through several pools where a fee-on-transfer, deflationary or hook-taxing token anywhere on the path makes the amounts reported by the router or by pair math differ from what actually moves. Returns the normalized `RuleResult` plus `routerCalls` (every router swap with its path, route kind and status) and `limitations`.

| `kind` | Meaning | Severity |
| --- | --- | --- |
| `credited-router-output` | The `amounts` returned by a strict router swap (`swapExactTokensForTokens`, `swapTokensForExactTokens` and the ETH variants) or a `getAmountsOut` / `getAmountsIn` quote is credited, minted or forwarded, although the recipient got less than the reported last amount. | high for a per-account credit or mint; medium for an aggregate counter or a forward |
| `chained-hop-amount` | A loop over hops feeds one hop's computed output (`getAmountOut`, `quote`, `amounts[i + 1]`) into the next hop's transfer or swap without reading a balance in the loop. | medium |
| `strict-router-multihop` | A strict router swap takes a multi-hop or caller-supplied path and the function never measures balances: a taxed intermediate token fails the pair invariant and the route reverts. | low |

Confidence is `medium` when the path is known to have more than two tokens and `low` when it is caller-supplied or of unknown length. Each finding records the router call, the path, the line where the amount is used, the severity rationale and the remediation.

## Accepted patterns

- The `...SupportingFeeOnTransferTokens` router variants.
- Functions that read `balanceOf` at least twice (balance-before / balance-after); a hop loop that reads a balance inside the loop.
- Fixed two-token paths (`new address[](2)`), which are single-hop and covered by `GG-TOKEN-FEE-001`.
- An explicit exclusion in or just above the contract: `@custom:no-fee-on-transfer`, `gasguard-no-fot`, or a comment such as "fee-on-transfer tokens are not supported".

## Limitations (never treated as safe)

- Bases not defined in the analyzed source, internal swap helpers whose bodies are not in the source, and library-style calls such as `SwapLib.swap(...)` are listed in `limitations` instead of being analyzed.
- Functions inherited from an in-source base are analyzed once, in the base that declares them.
- Uniswap V2 style router and pair semantics, Solidity 0.6 – 0.8.x, one source string; the tokens' code is not visible.
- Malformed, empty, oversized or non-Solidity input returns `analyzed: false` with diagnostics; no project scripts or configuration are executed.
