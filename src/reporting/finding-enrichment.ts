import { createHash } from "node:crypto";

export interface RelatedLocation {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  message: string;
}

export interface RemediationExample {
  ruleId: string;
  language: "solidity" | "rust";
  beforeSnippet: string;
  afterSnippet: string;
  summary: string;
}

export interface FalsePositiveRationale {
  ruleId: string;
  conditions: string[];
  guidance: string;
}

export interface NormalizedFindingInput {
  ruleId: string;
  file: string;
  startLine: number;
  endLine: number;
  message: string;
  analyzerVersion: string;
  relatedLocations?: RelatedLocation[];
}

export interface EnrichedFinding extends NormalizedFindingInput {
  fingerprint: string;
  remediationExample?: RemediationExample;
  falsePositiveRationale?: FalsePositiveRationale;
  relatedLocations: RelatedLocation[];
}

const REMEDIATION_EXAMPLES: Record<string, RemediationExample> = {
  "GG-LOOP-STORAGE": {
    ruleId: "GG-LOOP-STORAGE",
    language: "solidity",
    beforeSnippet: "for (uint i = 0; i < items.length; i++) { total += items[i]; }",
    afterSnippet: "uint len = items.length; for (uint i = 0; i < len; ) { total += items[i]; unchecked { ++i; } }",
    summary: "Cache array length in memory and use unchecked loop increment.",
  },
  "GG-CUSTOM-ERROR": {
    ruleId: "GG-CUSTOM-ERROR",
    language: "solidity",
    beforeSnippet: 'require(amount > 0, "Invalid amount");',
    afterSnippet: "if (amount == 0) revert InvalidAmount();",
    summary: "Replace string revert reasons with custom errors to save deployment and runtime gas.",
  },
};

const FALSE_POSITIVE_RATIONALES: Record<string, FalsePositiveRationale> = {
  "GG-LOOP-STORAGE": {
    ruleId: "GG-LOOP-STORAGE",
    conditions: ["Loop body mutates the storage array length dynamically."],
    guidance: "Suppress only when array length is intentionally resized on each iteration.",
  },
  "GG-CUSTOM-ERROR": {
    ruleId: "GG-CUSTOM-ERROR",
    conditions: ["Target compiler version is below Solidity 0.8.4."],
    guidance: "Retain require strings only when targeting legacy compilers prior to 0.8.4.",
  },
};

export function computeFindingFingerprint(finding: NormalizedFindingInput): string {
  const payload = JSON.stringify({
    ruleId: finding.ruleId,
    file: finding.file,
    startLine: finding.startLine,
    endLine: finding.endLine,
    analyzerVersion: finding.analyzerVersion,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

export function enrichFinding(finding: NormalizedFindingInput): EnrichedFinding {
  const sortedRelated = [...(finding.relatedLocations ?? [])].sort((a, b) =>
    `${a.file}:${a.startLine}:${a.id}`.localeCompare(`${b.file}:${b.startLine}:${b.id}`),
  );
  return {
    ...finding,
    relatedLocations: sortedRelated,
    fingerprint: computeFindingFingerprint(finding),
    remediationExample: REMEDIATION_EXAMPLES[finding.ruleId],
    falsePositiveRationale: FALSE_POSITIVE_RATIONALES[finding.ruleId],
  };
}

export function exportFindingsToSarif(findings: EnrichedFinding[]) {
  const rulesMap = new Map<string, { id: string; shortDescription: { text: string }; helpUri?: string }>();
  for (const f of findings) {
    if (!rulesMap.has(f.ruleId)) {
      rulesMap.set(f.ruleId, {
        id: f.ruleId,
        shortDescription: {
          text: f.remediationExample?.summary ?? `GasGuard rule ${f.ruleId}`,
        },
      });
    }
  }

  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [
      {
        tool: {
          driver: {
            name: "GasGuard",
            rules: Array.from(rulesMap.values()),
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          message: { text: f.message },
          partialFingerprints: {
            primaryLocationLineHash: f.fingerprint,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: { startLine: f.startLine, endLine: f.endLine },
              },
            },
          ],
          relatedLocations: f.relatedLocations.map((loc, idx) => ({
            id: idx + 1,
            message: { text: loc.message },
            physicalLocation: {
              artifactLocation: { uri: loc.file },
              region: { startLine: loc.startLine, endLine: loc.endLine },
            },
          })),
          properties: {
            remediationExample: f.remediationExample ?? null,
            falsePositiveRationale: f.falsePositiveRationale ?? null,
          },
        })),
      },
    ],
  };
}
