/**
 * Oracle and randomness detectors for issues #1492-#1495.
 */
import { DetectorResult, buildResult, extractFunctions, failedResult, validateSource } from "../_shared/solidity-source";

const RULES = {
  randomness: "math-predictable-block-randomness",
  freshness: "oracle-incomplete-round-freshness",
  decimals: "oracle-mixed-feed-decimals",
  fallback: "oracle-stale-fallback-price",
} as const;

function analyze(code: string, rule: string, test: (body: string) => boolean, why: string, suggestion: string): DetectorResult {
  const v = validateSource(code);
  if (!v.ok) return failedResult(rule, v.diagnostics, ["single-file textual analysis"], suggestion);
  const findings = [];
  for (const fn of extractFunctions(v.clean)) {
    if (test(fn.body)) {
      findings.push({ ruleId: rule, severity: "high" as const, confidence: "medium" as const, line: fn.line ?? 1, message: why, suggestion });
    }
  }
  return buildResult(rule, findings, [], ["single-file textual analysis"], suggestion);
}

/** #1492: randomness derived from block properties. */
export function detectPredictableRandomness(code: string): DetectorResult {
  return analyze(code, RULES.randomness,
    (b) => /\b(?:blockhash|block\.prevrandao|block\.timestamp|block\.number)\b/.test(b) && /%\s*\w+|\[\s*\w+\s*\]/.test(b) && /\bwinner|prize|lottery|raffle|reward/i.test(b),
    "a valuable outcome is selected using block-derived randomness",
    "Use a verifiable random function or a commit-reveal scheme with a delay.");
}

/** #1493: freshness check ignores round completeness. */
export function detectIncompleteRoundFreshness(code: string): DetectorResult {
  return analyze(code, RULES.freshness,
    (b) => /updatedAt|timestamp|roundId/i.test(b) && /answer|price|latestRoundData/i.test(b) && !/answeredInRound|completed|isComplete/i.test(b),
    "oracle freshness is checked without verifying that the round is complete",
    "Require answeredInRound >= roundId and a non-zero answer before using the price.");
}

/** #1494: mixed-feed decimal normalization errors. */
export function detectMixedFeedDecimals(code: string): DetectorResult {
  return analyze(code, RULES.decimals,
    (b) => /decimals\s*\(/.test(b) && /latestRoundData|answer/i.test(b) && !/10\s*\*\s*\*|10\*\*|scale|normaliz/i.test(b),
    "prices from feeds with different decimals are used without normalization",
    "Scale every feed answer to a common precision before comparison or arithmetic.");
}

/** #1495: stale fallback silently reuses old prices. */
export function detectStaleFallback(code: string): DetectorResult {
  return analyze(code, RULES.fallback,
    (b) => /try_|catch/.test(b) && /price|answer/i.test(b) && /lastPrice|cachedPrice|fallback/i.test(b) && !/revert|stale|expired/i.test(b),
    "a failed oracle call falls back to an old price without a freshness bound",
    "Bound the fallback by age and revert or flag the price when the cache is stale.");
}
