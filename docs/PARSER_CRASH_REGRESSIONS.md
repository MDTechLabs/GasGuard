# Parser crash regressions

Run: `pnpm exec jest libs/engine/core/parser-crash-regression.spec.ts`

## Adding a reported crash

Reduce the input to the smallest file that still crashes, remove anything private, and put it in
`tests/fixtures/parser-crashes/` with the right extension.

## Ownership and failure handling

- The engine maintainers own this check.
- A failure means a parser threw, timed out or gave no tree. Fix the parser; do not delete the fixture.
- The check blocks merge and release. There is no skip flag or `continue-on-error`.
