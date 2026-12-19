# Interprocedural Traces & Multi-Compiler Diagnostics

- **Interprocedural Evidence Traces**: `buildInterproceduralEvidenceTrace()` records ordered caller-to-callee steps for reproducible cross-function findings.
- **Source-Unit Cycle Detection**: `detectSourceGraphCycles()` deterministically detects import cycles across Solidity source units.
- **Multi-Compiler Version Support**: `resolveCompilerProfilesForUnits()` maps distinct compiler versions per source unit within a single repository.
- **Optimizer & via-IR Validation**: `validateOptimizerAndViaIrMetadata()` flags missing compiler metadata, conflicting optimizer run counts, and `viaIR` configurations with disabled optimization.
