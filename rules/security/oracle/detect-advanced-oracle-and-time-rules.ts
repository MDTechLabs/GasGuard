/**
 * Protocol-aware detectors for issues #1490, #1491, #1496, #1497.
 */
import { DetectorResult, buildResult, extractFunctions, failedResult, validateSource } from "../_shared/solidity-source";

const RULES = {
  blockNumber: "time-block-number-economic-logic",
  prevrandao: "math-manipulable-prevrandao",
  sequencer: "oracle-missing-sequencer-uptime",
  bounds: "oracle-unsafe-answer-bounds",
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

/** #1490: block.number used in time-sensitive economic logic. */
export function detectBlockNumberEconomics(code: string): DetectorResult {
  return analyze(code, RULES.blockNumber,
    (b) => /\bblock\.number\b/.test(b) && /(?:reward|interest|yield| APY|apr|fee|rate|stake|vest|unlock)/i.test(b),
    "block.number drives time-sensitive economic logic and can be manipulated by skipping blocks",
    "Use a time-weighted oracle or block.timestamp with an explicit tolerance for economic calculations.");
}

/** #1491: prevrandao used where a manipulable outcome is valuable. */
export function detectPrevrandaoDecision(code: string): DetectorResult {
  return analyze(code, RULES.prevrandao,
    (b) => /prevrandao|difficulty/.test(b) && /(?:winner|prize|lottery|raffle|reward|select|pick)/i.test(b) && !/chainlink|VRF|fulfillRandomWords/i.test(b),
    "block.prevrandao selects a valuable outcome and is biasable by the block proposer",
    "Use a verifiable random function with a delay instead of prevrandao.");
}

/** #1496: L2 feed used without a sequencer-uptime check. */
export function detectMissingSequencerUptime(code: string): DetectorResult {
  return analyze(code, RULES.sequencer,
    (b) => /latestRoundData|price|answer/i.test(b) && /l2|optimism|arbitrum|sequencer/i.test(b) && !/sequencerUptime|sequencer.*feed|uptime.*check/i.test(b),
    "an L2 price feed is consumed without checking sequencer uptime",
    "Check the sequencer uptime feed and require a grace period after recovery before trusting prices.");
}

/** #1497: oracle answer used without bounds or sentinel checks. */
export function detectUnsafeOracleBounds(code: string): DetectorResult {
  return analyze(code, RULES.bounds,
    (b) => /latestRoundData|answer|price/i.test(b) && !/(?:>=\s*0|>\s*0|isPositive|MIN_ANSWER|MAX_ANSWER|bounded|sentinel)/i.test(b),
    "oracle answer is consumed without validating bounds or sentinel values",
    "Reject non-positive answers and values outside the configured min/max bounds.");
}

/** #1498: TWAP observation-window manipulation exposure. */
export { detectTwapObservationWindowManipulation, RULE_ID as TWAP_RULE_ID } from "./detect-twap-observation-window-manipulation";
