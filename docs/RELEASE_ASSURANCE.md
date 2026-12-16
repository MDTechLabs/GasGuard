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
