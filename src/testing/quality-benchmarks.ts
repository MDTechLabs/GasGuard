export interface ExplainabilitySnapshot {
  ruleId: string;
  baselineFingerprints: string[];
  currentFingerprints: string[];
  added: string[];
  removed: string[];
}

export interface LabeledFindingSample {
  ruleFamily: string;
  predictedPositive: boolean;
  actualPositive: boolean;
}

export interface RuleFamilyMetrics {
  ruleFamily: string;
  precision: number;
  recall: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
}

export interface SafeWrapperContext {
  ruleId: string;
  wrappersPresent: string[];
  requiredWrappers: string[];
}

export interface DifferentialObservation {
  ruleId: string;
  locationKey: string;
  gasGuardDetected: boolean;
  referenceAnalyzerDetected: boolean;
}

export function generateExplainabilitySnapshot(
  ruleId: string,
  baselineFingerprints: string[],
  currentFingerprints: string[],
): ExplainabilitySnapshot {
  const baseSet = new Set(baselineFingerprints);
  const currSet = new Set(currentFingerprints);
  const added = [...currSet].filter((fp) => !baseSet.has(fp)).sort();
  const removed = [...baseSet].filter((fp) => !currSet.has(fp)).sort();
  return {
    ruleId,
    baselineFingerprints: [...baseSet].sort(),
    currentFingerprints: [...currSet].sort(),
    added,
    removed,
  };
}

export function computeRuleFamilyPrecisionRecall(
  samples: LabeledFindingSample[],
): RuleFamilyMetrics[] {
  const byFamily = new Map<string, { tp: number; fp: number; fn: number }>();
  for (const s of samples) {
    const entry = byFamily.get(s.ruleFamily) ?? { tp: 0, fp: 0, fn: 0 };
    if (s.predictedPositive && s.actualPositive) entry.tp += 1;
    else if (s.predictedPositive && !s.actualPositive) entry.fp += 1;
    else if (!s.predictedPositive && s.actualPositive) entry.fn += 1;
    byFamily.set(s.ruleFamily, entry);
  }

  return Array.from(byFamily.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ruleFamily, { tp, fp, fn }]) => ({
      ruleFamily,
      precision: tp + fp === 0 ? 1 : tp / (tp + fp),
      recall: tp + fn === 0 ? 1 : tp / (tp + fn),
      truePositives: tp,
      falsePositives: fp,
      falseNegatives: fn,
    }));
}

export function evaluateSafeWrapperSuppression(ctx: SafeWrapperContext): {
  suppressed: boolean;
  matchedWrapper: string | null;
} {
  const matched = ctx.requiredWrappers.find((w) => ctx.wrappersPresent.includes(w)) ?? null;
  return {
    suppressed: matched !== null,
    matchedWrapper: matched,
  };
}

export function runDifferentialAnalyzerComparison(observations: DifferentialObservation[]) {
  const agreements = observations.filter(
    (o) => o.gasGuardDetected === o.referenceAnalyzerDetected,
  );
  const divergences = observations
    .filter((o) => o.gasGuardDetected !== o.referenceAnalyzerDetected)
    .sort((a, b) => a.locationKey.localeCompare(b.locationKey));
  return {
    total: observations.length,
    agreementCount: agreements.length,
    divergenceCount: divergences.length,
    divergences,
  };
}
