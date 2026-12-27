/**
 * GG-DATAFLOW-STORAGE-REF-001 — Detects uninitialized, branch-conditionally
 * initialized, aliased, tuple-skipped, and dangling Solidity storage references
 * in complex assignments.
 *
 * Consumes `analyzeStorageReferences` (`rules/security/lib/solidity-storage-ref.ts`).
 * Distinguishes provable uninitialized/dangling storage pointer hazards from
 * valid inline assembly slot bindings (ERC-7201 / EIP-2535 `$.slot := ...`) and
 * unresolved dynamic boundaries.
 */
import {
  Confidence,
  RuleResult,
  SecurityFinding,
  Severity,
} from '../lib/solidity-lite';
import { ProjectSource } from '../lib/project-model';
import {
  StorageRefLimits,
  StorageRefObservation,
  analyzeStorageReferences,
} from '../lib/solidity-storage-ref';

export const RULE_ID = 'GG-DATAFLOW-STORAGE-REF-001';

export interface UninitializedStorageRefOptions {
  limits?: Partial<StorageRefLimits>;
  maxFindings?: number;
}

function classifyKind(obs: StorageRefObservation): string {
  if (obs.ref.state === 'dangling') return 'dangling-storage-ref-write';
  if (obs.useKind === 'return-uninitialized') return 'uninitialized-storage-return';
  if (obs.useKind === 'alias-rhs' || obs.ref.aliasedFrom) {
    return 'uninitialized-storage-alias';
  }
  if (obs.fromBranchMerge || obs.ref.state === 'maybe-uninitialized') {
    return 'branch-uninitialized-storage-ref';
  }
  return 'uninitialized-storage-pointer-write';
}

function chooseSeverity(obs: StorageRefObservation): {
  severity: Severity;
  rationale: string;
} {
  if (
    obs.useKind === 'member-write' ||
    obs.useKind === 'index-write' ||
    obs.useKind === 'push-pop-write'
  ) {
    if (obs.ref.state === 'dangling') {
      return {
        severity: 'high',
        rationale:
          'Writing through a dangling storage reference after `pop()` or `delete` corrupts adjacent or zeroed storage slots.',
      };
    }
    return {
      severity: 'critical',
      rationale:
        'Writing through an uninitialized or conditionally uninitialized storage reference overwrites unintended storage slots (including slot 0 in legacy Solidity).',
    };
  }
  if (obs.useKind === 'return-uninitialized') {
    return {
      severity: 'high',
      rationale:
        'Returning an uninitialized storage reference lets callers read or mutate unintended contract storage slots.',
    };
  }
  return {
    severity: 'high',
    rationale:
      'Aliasing, passing, or dereferencing an uninitialized storage reference propagates an invalid slot pointer across complex assignments.',
  };
}

function chooseConfidence(obs: StorageRefObservation): {
  confidence: Confidence;
  evidence: string[];
} {
  const traceEvidence = obs.ref.trace.map(
    (t) => `[${t.step}] ${t.contract}.${t.function} (L${t.line}): ${t.summary}`,
  );
  const hasUnresolved = obs.ref.taintedByDynamic || obs.unresolvedBoundaries.length > 0;

  if (hasUnresolved) {
    return {
      confidence: 'low',
      evidence: [
        ...traceEvidence,
        `Confidence downgraded to low due to unresolved dynamic boundary: ${obs.unresolvedBoundaries.join(', ') || 'dynamic expression'}`,
      ],
    };
  }

  if (obs.ref.state === 'uninitialized' || obs.ref.state === 'dangling') {
    return {
      confidence: 'high',
      evidence: [
        ...traceEvidence,
        `Storage reference \`${obs.variable}\` is provably \`${obs.ref.state}\` at \`${obs.useKind}\`.`,
      ],
    };
  }

  return {
    confidence: 'high',
    evidence: [
      ...traceEvidence,
      `Control-flow merge leaves storage reference \`${obs.variable}\` uninitialized on at least one reachable path before \`${obs.useKind}\`.`,
    ],
  };
}

function buildRemediation(obs: StorageRefObservation): string {
  const v = obs.variable;
  if (obs.ref.state === 'dangling') {
    return `Do not retain storage reference \`${v}\` across \`${obs.ref.backingCollection ?? 'array'}.pop()\` or \`delete\`; copy needed fields to \`memory\` before shrinking or deleting the collection.`;
  }
  if (obs.useKind === 'return-uninitialized') {
    return `Assign \`${v}\` to a valid storage location on every control-flow path (or revert on uninitialized branches) before returning.`;
  }
  return `Initialize \`${v}\` explicitly to a valid storage slot on all control-flow paths before using it, or declare it as \`memory\` if a temporary copy was intended.`;
}

/**
 * Detects uninitialized and dangling storage references in complex Solidity
 * assignments. Never throws.
 */
export function detectUninitializedStorageRef(
  input: string | ProjectSource[],
  options: UninitializedStorageRefOptions = {},
): RuleResult {
  const report = analyzeStorageReferences(input, options.limits);
  if (!report.analyzed) {
    return {
      ruleId: RULE_ID,
      analyzed: false,
      findings: [],
      diagnostics: report.diagnostics,
      limitations: report.limitations,
    };
  }

  const maxFindings = options.maxFindings ?? 100;
  const findings: SecurityFinding[] = [];
  const emitted = new Set<string>();

  for (const obs of report.observations) {
    const kind = classifyKind(obs);
    const key = `${obs.file}:${obs.line}:${obs.variable}:${obs.useKind}`;
    if (emitted.has(key) || findings.length >= maxFindings) continue;
    emitted.add(key);

    const { severity, rationale } = chooseSeverity(obs);
    const { confidence, evidence } = chooseConfidence(obs);

    findings.push({
      ruleId: RULE_ID,
      kind,
      severity,
      confidence,
      file: obs.file,
      line: obs.line,
      column: obs.column,
      contract: obs.contract,
      function: obs.function,
      message: `Storage reference \`${obs.variable}\` (${obs.ref.declaredType} storage) is ${obs.ref.state} when used at ${obs.useKind}.`,
      severityRationale: rationale,
      confidenceEvidence: evidence,
      remediation: buildRemediation(obs),
      details: {
        variable: obs.variable,
        declaredType: obs.ref.declaredType,
        state: obs.ref.state,
        useKind: obs.useKind,
        isReturnParam: obs.ref.isReturnParam,
        backingCollection: obs.ref.backingCollection,
        aliasedFrom: obs.ref.aliasedFrom,
        fromBranchMerge: obs.fromBranchMerge,
        unresolvedBoundaries: obs.unresolvedBoundaries,
        expression: obs.expression,
        evidenceTrace: obs.ref.trace,
      },
    });
  }

  return {
    ruleId: RULE_ID,
    analyzed: true,
    findings,
    diagnostics: report.diagnostics,
    limitations: report.limitations,
  };
}
