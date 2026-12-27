/**
 * GG-DATAFLOW-SENTINEL-001 — Tracks sentinel values (`0`, `address(0)`, `bytes32(0)`,
 * `type(uint256).max`, `type(int256).min`, `delete`, and named sentinel constants)
 * through storage variables and control-flow branches to critical sinks.
 *
 * Consumes the branch- and storage-sensitive semantic model in
 * `rules/security/lib/solidity-sentinel-flow.ts` (built on `ProjectModel`).
 * Distinguishes provable sentinel flows from unresolved dynamic boundaries
 * (inline assembly, external calls, virtual overrides, unresolved inherited bases)
 * and never emits high-confidence findings when dynamic boundaries prevent a
 * sound conclusion.
 */
import {
  Confidence,
  RuleResult,
  SecurityFinding,
  Severity,
} from '../lib/solidity-lite';
import { ProjectSource } from '../lib/project-model';
import {
  SentinelAnalysisLimits,
  SentinelSinkObservation,
  analyzeSentinelFlows,
} from '../lib/solidity-sentinel-flow';

export const RULE_ID = 'GG-DATAFLOW-SENTINEL-001';

export interface SentinelDetectorOptions {
  limits?: Partial<SentinelAnalysisLimits>;
  maxFindings?: number;
}

function classifyFindingKind(obs: SentinelSinkObservation): string {
  if (obs.fromBranchMerge) return 'sentinel-branch-merge-leak';
  if (obs.sinkKind === 'division-modulo' || obs.sinkKind === 'sentinel-arithmetic') {
    return 'sentinel-arithmetic-sink';
  }
  if (obs.value.origin === 'storage' || obs.value.origin === 'inherited-storage') {
    return 'sentinel-storage-unchecked-read';
  }
  return 'sentinel-address-sink';
}

function chooseSeverity(obs: SentinelSinkObservation): {
  severity: Severity;
  rationale: string;
} {
  if (obs.sinkKind === 'division-modulo') {
    return {
      severity: 'high',
      rationale:
        'A zero sentinel reaching a division or modulo divisor causes deterministic revert (DoS) or corrupted accounting.',
    };
  }
  if (obs.sinkKind === 'address-call' || obs.sinkKind === 'token-transfer') {
    return {
      severity: 'high',
      rationale:
        'A zero-address or deleted sentinel reaching a call or token transfer sink can permanently burn funds, invoke address(0), or break protocol invariants.',
    };
  }
  if (obs.sinkKind === 'sentinel-arithmetic') {
    return {
      severity: 'high',
      rationale:
        'Performing arithmetic or transfer sizing on a sentinel boundary value (such as type(uint256).max or type(int256).min) triggers overflow/underflow DoS or misinterprets an unset sentinel as a real quantity.',
    };
  }
  return {
    severity: 'medium',
    rationale:
      'An unguarded sentinel value propagates into a sensitive sink without an explicit sentinel check.',
  };
}

function chooseConfidence(obs: SentinelSinkObservation): {
  confidence: Confidence;
  evidence: string[];
} {
  const traceEvidence = obs.value.trace.map(
    (t) => `[${t.step}] ${t.contract}${t.function ? `.${t.function}` : ''} (L${t.line}): ${t.summary}`,
  );
  const hasUnresolved = obs.value.taintedByDynamic || obs.unresolvedBoundaries.length > 0;

  if (hasUnresolved) {
    return {
      confidence: 'low',
      evidence: [
        ...traceEvidence,
        `Confidence downgraded to low due to unresolved dynamic boundary: ${obs.unresolvedBoundaries.join(', ') || 'dynamic expression'}`,
      ],
    };
  }

  if (obs.value.state === 'definite-sentinel') {
    return {
      confidence: 'high',
      evidence: [
        ...traceEvidence,
        `Value \`${obs.variable}\` is provably in state \`definite-sentinel\` (${obs.value.sentinelKind ?? 'sentinel'}) with no dominating guard.`,
      ],
    };
  }

  if (obs.fromBranchMerge && obs.value.explicitSentinel) {
    return {
      confidence: 'high',
      evidence: [
        ...traceEvidence,
        `Control-flow merge combines an explicit sentinel branch with a non-sentinel branch without guarding \`${obs.variable}\` before the sink.`,
      ],
    };
  }

  return {
    confidence: 'medium',
    evidence: [
      ...traceEvidence,
      `Value \`${obs.variable}\` may hold sentinel \`${obs.value.sentinelKind ?? 'default'}\` (${obs.value.state}) along at least one reachable path.`,
    ],
  };
}

function buildRemediation(obs: SentinelSinkObservation): string {
  const v = obs.variable;
  switch (obs.value.sentinelKind) {
    case 'zero-address':
      return `Guard \`${v}\` against \`address(0)\` before the ${obs.sinkKind} sink (for example \`require(${v} != address(0), "zero address")\` or an explicit branch handling the unset sentinel).`;
    case 'zero-number':
      return `Validate \`${v} != 0\` (or \`${v} > 0\`) before using it in \`${obs.sinkKind}\`, or handle the zero sentinel explicitly before arithmetic.`;
    case 'max-uint':
      return `Check \`${v} != type(uint256).max\` (or the declared sentinel constant) before arithmetic or transfers so the sentinel is never treated as a live quantity.`;
    case 'min-int':
      return `Check \`${v} != type(int256).min\` before signed arithmetic or negation to prevent sentinel overflow/misinterpretation.`;
    default:
      return `Validate \`${v}\` against its sentinel value on all control-flow paths before the ${obs.sinkKind} sink, or separate sentinel status into an explicit boolean flag.`;
  }
}

/**
 * Detects unguarded sentinel values flowing through storage and control-flow
 * branches into critical Solidity sinks. Never throws.
 */
export function detectSentinelValueFlow(
  input: string | ProjectSource[],
  options: SentinelDetectorOptions = {},
): RuleResult {
  const report = analyzeSentinelFlows(input, options.limits);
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
  const notes: string[] = [];

  for (const obs of report.observations) {
    // Only report concrete sentinel provenance: explicit sentinel literal/delete,
    // explicit branch-merge sentinel, or uninitialized local variable.
    // Plain uninitialized storage variables without an explicit sentinel write are
    // skipped to avoid false positives on proxy/initializer-configured state.
    const concreteProvenance =
      obs.value.explicitSentinel ||
      obs.fromBranchMerge ||
      (obs.value.state === 'uninitialized' && obs.value.origin === 'local');

    if (!concreteProvenance) {
      notes.push(
        `Skipped non-explicit uninitialized storage read of ${obs.contract}.${obs.variable} at L${obs.line}.`,
      );
      continue;
    }

    const kind = classifyFindingKind(obs);
    const dedupKey = `${obs.file}:${obs.line}:${obs.variable}:${obs.sinkKind}`;
    if (emitted.has(dedupKey) || findings.length >= maxFindings) continue;
    emitted.add(dedupKey);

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
      message: `Sentinel value (${obs.value.sentinelKind ?? obs.value.state}) in \`${obs.variable}\` reaches ${obs.sinkKind} sink without a dominating guard.`,
      severityRationale: rationale,
      confidenceEvidence: evidence,
      remediation: buildRemediation(obs),
      details: {
        variable: obs.variable,
        sentinelKind: obs.value.sentinelKind ?? 'unknown',
        sentinelState: obs.value.state,
        sinkKind: obs.sinkKind,
        origin: obs.value.origin,
        fromBranchMerge: obs.fromBranchMerge,
        unresolvedBoundaries: obs.unresolvedBoundaries,
        expression: obs.expression,
        evidenceTrace: obs.value.trace,
      },
    });
  }

  return {
    ruleId: RULE_ID,
    analyzed: true,
    findings,
    diagnostics: report.diagnostics,
    limitations: report.limitations,
    notes: notes.length > 0 ? notes : undefined,
  };
}
