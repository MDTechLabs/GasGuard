# Solidity semantic follow-ups

GasGuard now has conservative, evidence-gated protocol findings for ERC-777 hooks, ERC-4626 inflation/donation patterns, rebasing share accounting, and decimal normalization. Ambiguous source is not treated as safe.

Import remappings, user-defined value types, canonical overload resolution, and source-map offsets remain compiler-fidelity workstreams. They require a canonical Solidity AST adapter that preserves source-unit identity, byte offsets, declaration references, compiler version, and remapping metadata. Unsupported inputs should remain explicit limitations until that adapter and its fixtures are available.
