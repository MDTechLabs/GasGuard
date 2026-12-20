# Solidity semantic follow-ups

GasGuard now has conservative, evidence-gated protocol findings for ERC-777 hooks, ERC-4626 inflation/donation patterns, rebasing share accounting, and decimal normalization. Ambiguous source is not treated as safe.

Import remappings, user-defined value types, canonical overload resolution, and source-map offsets remain compiler-fidelity workstreams. They require a canonical Solidity AST adapter that preserves source-unit identity, byte offsets, declaration references, compiler version, and remapping metadata. Unsupported inputs should remain explicit limitations until that adapter and its fixtures are available.
The Solidity plugin now emits conservative, evidence-gated protocol findings for ERC-777 hooks, ERC-4626 inflation/donation patterns, rebasing share accounting, and decimal normalization. It deliberately does not infer safety when compiler semantics are unavailable.

The compiler-fidelity workstreams for import remappings, user-defined value types, canonical overload resolution, and source-map offsets require a canonical Solidity AST adapter. Until that adapter is available, unsupported inputs must be reported as limitations rather than silently normalized. The next implementation should preserve source-unit identity, byte offsets, declaration references, compiler version, and remapping metadata in the intermediate representation, with fixtures covering supported and malformed inputs.
