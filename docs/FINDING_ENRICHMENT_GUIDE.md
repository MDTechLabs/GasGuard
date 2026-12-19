# Finding Enrichment and SARIF Export Guide

GasGuard enriches normalized findings deterministically without modifying existing rule IDs or exposing customer secrets.

- **Remediation Examples (`remediationExample`)**: Machine-readable `beforeSnippet` and `afterSnippet` pairs per rule ID.
- **False-Positive Rationale (`falsePositiveRationale`)**: Rule-specific conditions explaining when a finding may be benign and how to document suppressions.
- **Related Locations (`relatedLocations`)**: Deterministic, path- and line-sorted references exported alongside primary locations.
- **SARIF Fingerprints & Rule Metadata**: Stable SHA-256 `partialFingerprints.primaryLocationLineHash` values and mapped `tool.driver.rules` entries in SARIF 2.1.0 exports.
