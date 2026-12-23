# Assembly blocks bypassing checked arithmetic (`GG-ASM-ARITH-001`)

Detector: `rules/security/assembly/detect-assembly-checked-arithmetic.ts` · Tests: `rules/security/assembly/__tests__/detect-assembly-checked-arithmetic.spec.ts`

Issue: #1473

## What it detects

Solidity 0.8 checked arithmetic reverts on overflow, underflow, and division by zero. The Yul opcodes `add`, `sub`, `mul`, `div`, `mod`, and `exp` wrap (or return zero for division by zero) instead, so arithmetic moved into an inline `assembly { ... }` block loses those protections unless the surrounding code re-establishes them.

The detector consumes the normalized source model used by the other lexical detectors (`prepareSource` + `buildSourceModel`: contracts, effective/inherited functions, modifiers, state variables) and then, for each Yul arithmetic call:

1. Resolves operand provenance through `let`/`:=` bindings: function parameters and `calldataload` are caller-controlled, `sload`/state variables are state-derived, literals/constants are provable, and external-call results or user-defined Yul function results are unresolved dynamic values.
2. Looks for a dominating guard: a Solidity `require`/`assert` or `if (...) revert` before the block relating the operands, a preceding Yul check such as `if lt(a, b) { revert(...) }` or `if iszero(b) { revert(...) }`, or a post-check on the result (`if lt(result, a) { revert(...) }` for `add`, `div(result, a) == b` for `mul`).
3. Requires sink evidence: the result must flow — through assignments, including branch merges — into an `sstore`/`mstore`/`mstore8` value, a `return`, an assignment back to a Solidity parameter/state/return variable, or a Yul function return variable.

| `kind` | Meaning | Severity / confidence |
| --- | --- | --- |
| `assembly-checked-arithmetic-bypass` | Unguarded Yul arithmetic with provable operands reaches a sink. Caller-controlled operands in an unguarded public/external function are high/high; internal, modifier-guarded, or state-derived operands are medium/medium. | high / medium |
| `unresolved-assembly-arithmetic` | Unguarded Yul arithmetic reaches a sink, but an operand arrives through an external call, dynamic dispatch, or a user-defined Yul function. The bypass is real but exploitability is not proven, so it is not asserted as confidently unsafe. | medium / low |

Every finding carries the stable rule id `GG-ASM-ARITH-001`, the exact source location of the arithmetic call, evidence for operand provenance and sink flow, a confidence rationale, remediation naming the missing invariant, and structured `details` (`operation`, `operands`, `origins`, `sink`, `guarded`).

## Accepted (safe) patterns

- A dominating Solidity guard, e.g. `require(a >= b)` before `sub(a, b)`, or `require(b != 0)` before `div(a, b)`.
- A preceding Yul revert guard, e.g. `if lt(a, b) { revert(0, 0) }` before `sub(a, b)`.
- A post-check on the arithmetic result before it is used.
- Provably safe shapes: identity operands (`mul(x, 1)`, `add(x, 0)`, `div(x, 1)`), division/modulo by a non-zero literal, small literal computations, and `add`/`mul` of at-most-`uint128`/`int128` Solidity parameters (which cannot overflow a 256-bit word; `sub` is never exempted this way).
- Arithmetic whose result is discarded (`pop(...)`), unused, or only feeds a condition — syntactic similarity alone is not reported.
- The semantically equivalent checked-Solidity form (`return a + b;`) produces no finding.

## Assumptions and limitations

- Solidity 0.6 – 0.8.x, one source string; Yul is analyzed lexically within each block (no control-flow graph) and user-defined Yul functions are not followed — their results are unresolved boundaries.
- Provenance is tracked through bindings to depth four. Solidity locals other than parameters, cross-function flows, and guards defined in bases not present in the source are not resolved; unresolved bases are reported in `limitations`.
- Guards are matched when they mention the operand roots with the required comparison. Guard arithmetic correctness and dominance across branches are approximated, so a check present on only one path may hide a finding.
- Only `add`/`sub`/`mul`/`div`/`mod`/`exp` are classified; `addmod`/`mulmod` and bitwise/shift operations are out of scope.
- Malformed, empty, or oversized input returns `analyzed: false` with diagnostics. Scanning stops with an `analysis-limit-exceeded` diagnostic after 500 assembly blocks or 5,000 arithmetic operations, returning partial results instead of crashing. No project scripts or configuration are executed.

## Fixtures

Vulnerable: `function run(uint256 a, uint256 b) external { assembly { sstore(0, add(a, b)) } }`, and branch-merged variants reaching one sink.

Safe: the same arithmetic under `require(a >= b)`, behind `if lt(a, b) { revert(0, 0) }`, behind the `add`/`mul` post-checks, with literal/identity operands, with `uint128` parameters for `add`/`mul`, or in checked Solidity outside assembly. More cases are in the spec.
