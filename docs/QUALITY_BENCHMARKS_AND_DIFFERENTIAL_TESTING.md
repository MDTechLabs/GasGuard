# Quality Benchmarks, Safe-Wrapper Suppression & Differential Testing

- **Explainability Snapshots**: `generateExplainabilitySnapshot()` produces deterministic sorted fingerprint diffs for CI regression failures.
- **Precision & Recall by Rule Family**: `computeRuleFamilyPrecisionRecall()` measures detector precision and recall per rule family.
- **Safe-Wrapper Suppression**: `evaluateSafeWrapperSuppression()` verifies deterministic suppression when audited wrappers (e.g. `ReentrancyGuard`, `SafeERC20`) are present.
- **Differential Testing**: `runDifferentialAnalyzerComparison()` compares GasGuard findings against independent Solidity analyzers and surfaces sorted divergences.
