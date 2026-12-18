# Release trust policy

Requirements for promoting a GasGuard release. This sets policy; it does not claim that each check is automated.
Related: [release assurance](RELEASE_ASSURANCE.md), [canary releases](CANARY_RELEASES.md), [incident response](SECURITY_INCIDENT_RESPONSE.md).

**Ownership:** the release manager owns every check below. A missing or failed result blocks the release.

## Signing and provenance (#1579)

- Sign every published artifact and publish its SHA-256 checksum and build provenance.
- Verify the signature from a clean environment before announcing the release.

## Dependency licenses (#1580)

- Every bundled dependency needs a known license that is compatible with the repository `LICENSE`.
- Unknown licenses fail the check. Exceptions need a written reason and an owner.

## Newly disclosed compiler bugs (#1581)

1. Triage: record the affected compiler versions, the trigger conditions and the severity.
2. Assess: decide whether findings could be missed or wrong for those versions.
3. Respond: add a detector or warning with a regression fixture, or record why none is needed.
4. Communicate: list affected versions and workarounds in the release notes.

## Canary corpus scan (#1582)

- Scan a fixed, versioned set of contracts with the current and candidate detectors.
- Review every added, removed or changed finding. Unexplained differences block promotion.
