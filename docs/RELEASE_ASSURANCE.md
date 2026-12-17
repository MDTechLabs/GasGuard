# Release assurance

The `Release Assurance` workflow runs every spec in `tests/release-assurance`
against recorded fixtures. It needs no credentials and no external services
beyond installing the locked dependencies.

## Ownership and failure handling

- **Owner:** GasGuard maintainers who cut releases.
- **Release-blocking:** any failing spec, or a run that did not finish. Do not
  release, skip the job or add `continue-on-error`.
- **On failure:** read the assertion, then either fix the regression or, for an
  intended breaking change, update the fixture in the same pull request and note
  it in the release notes.
- **Evidence:** the `release-assurance-evidence` artifact holds the Jest results,
  tool versions, commit and fixture checksums.

Run locally: `pnpm exec jest tests/release-assurance --ci`

## Checks

### CLI and API consumer compatibility

SARIF output, finding CSV columns and version 1 pagination cursors must match
`fixtures/consumer-contract.json`.

### Deterministic finding order

Every worker completion order must normalize to the same bytes, in the order
recorded in `fixtures/worker-findings.json`.

### Analyzer plugin contract

The plugin state machine must match `fixtures/plugin-contract-v1.json`, and
plugins written against it must keep working. A breaking change needs a new
contract fixture and a release note for plugin authors.

### Rule-pack rollback against finding baselines

After a rollback the tenant must get the baseline version again, and its finding
fingerprints must equal those in `fixtures/rule-pack-baseline.json`. The fixture
stands in for the analyzer, so this checks version selection and comparison, not
rule behaviour.

### Signed toolchain manifest

`libs/security/toolchain-manifest.ts` writes an Ed25519-signed SHA-256 manifest
and verifies downloads against it. Do not run a toolchain that fails. The release
owner holds the private key; it is not stored in this repository.

### Release install provenance

Every package in `pnpm-lock.yaml`, which the workflow installs with
`--frozen-lockfile`, must have a sha512 integrity hash and no tarball or git
source. Fix the dependency; do not edit the lockfile by hand.

### Prior CLI configuration files

Unversioned and version 1 files must still load, alone and through `extends`, and
a newer `configVersion` must be refused. Add a fixture with each new version.

### Security benchmark report

Each published release runs the labelled corpus in
`fixtures/security-benchmark-corpus.json` and attaches
`security-benchmark-report.json` to the evidence artifact. A missed or false
finding blocks the release.
