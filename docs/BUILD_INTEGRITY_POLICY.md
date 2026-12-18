# Build integrity policy

Requirements for building release artifacts. This sets policy; it does not claim that each check is automated.
Related: [dependency provenance](DEPENDENCY_PROVENANCE.md), [SBOM](SBOM.md), [release artifacts](RELEASE_ARTIFACT_POLICY.md).

**Ownership:** the release manager owns these checks. Any failure blocks the release and must not be bypassed.

## Dependency provenance (#1575)

- Install from the committed lockfile only, with integrity hashes present for every registry package.
- Reject dependencies from unapproved registries, Git URLs or local paths.

## SBOM (#1576)

- Publish one SBOM per distribution, for the CLI and for each service, in CycloneDX or SPDX format.
- Generate it from the same build as the artifact, and record the artifact's SHA-256 checksum.

## Compiler checksums (#1577)

- Pin the exact version and SHA-256 checksum of each compiler binary for each platform.
- Verify the checksum before running the binary. Stop on a mismatch and do not download a fallback.
- Change a pin only in a reviewed pull request that cites the official checksum source.

## Reproducible builds (#1578)

- Build the same commit twice in clean environments, then compare the SHA-256 checksums.
- Fix sources of variation such as timestamps, file order, locale and absolute paths.
- If the checksums differ, keep both artifacts and attach the differences to the failed run.
