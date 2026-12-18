# Detector verification policy

Requirements for changing security detectors. This sets policy; it does not claim that each check is automated.
Related: [golden output snapshots](GOLDEN_OUTPUT_SNAPSHOTS.md), [finding identity](finding-identity-and-provenance.md).

**Ownership:** the author of a detector change supplies the evidence and the reviewer confirms it.
An unexplained failure blocks the release. Never skip a check or update expected output just to make it pass.

## Metamorphic tests (#1568)

- Apply changes that keep behaviour the same: rename locals, reorder independent functions, add comments.
- The same rules must report the same findings before and after, ignoring names and line numbers.

## Mutation testing (#1569)

- Start with critical detectors. Remove or invert one condition at a time and run the detector's tests.
- A mutant that survives needs a new test, or a written reason why it is equivalent.

## Findings schema (#1573)

- Keep one golden file per published schema version, and never edit it after release.
- New optional fields are compatible. Removing, renaming or retyping a field needs a new version.

## Rule identifiers (#1574)

- Published rule IDs are permanent: never rename one or reuse it for another rule.
- Retire a rule by marking it deprecated and keeping its ID reserved.
- Compare the rule ID list with the previous release. A missing ID blocks the release.
