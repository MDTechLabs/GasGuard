# Package contents check

`@gasguard/cli` publishes only `dist/`. `scripts/check-package-contents.mjs` lists what `npm pack`
would ship and fails on test or fixture files and on secret-shaped content. The workflow uploads the
file list with SHA-256 checksums as `package-contents.json`.

## Ownership and failure handling

- The release owner owns this check.
- A failure blocks the release. Remove the file from the package; do not loosen the pattern to pass.
- If a real secret was found, rotate it, even if nothing was published.
