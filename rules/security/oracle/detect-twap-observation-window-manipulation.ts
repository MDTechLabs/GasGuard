/**
 * GG-ORACLE-TWAP-001 — TWAP observation-window manipulation exposure (#1498).
 *
 * Flags contracts that:
 *  1. Read a time-weighted average price from a Uniswap-V3-style pool
 *     (`observe`, `observeSingle`, `consult`, `getMovingAverage`) **and**
 *  2. Allow an unprivileged path to shrink the observation window, increase
 *     cardinality without settling, or set a short/zero window — so an attacker
 *     can bias the TWAP toward a recent manipulated spot price.
 *
 * Positive evidence required (both sides):
 *  - TWAP consumption (observe / cardinality window math feeding a price)
 *  - Writable window or cardinality control without a clearly privileged gate
 *    (`onlyOwner` / `onlyRole` / `governance` / timelock on the same function)
 *
 * Negative cases: owner-gated window changes, hardcoded windows with no setter,
 * Chainlink-only consumers, missing observe usage.
 *
 * Limitations: single-file textual analysis; inherited modifiers and cross-file
 * access control are not resolved. Unsupported compiler features are not
 * silently treated as safe — missing evidence yields no finding.
 */

export const RULE_ID = "GG-ORACLE-TWAP-001";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Confidence = "high" | "medium" | "low";

export interface TwapFinding {
  ruleId: string;
  severity: Severity;
  confidence: Confidence;
  line: number;
  message: string;
  impact: string;
  remediation: string;
  triggerPath: string;
}

export interface TwapDetectorResult {
  ruleId: string;
  findings: TwapFinding[];
  limitations: string[];
}

const TWAP_READ =
  /\b(observe|observeSingle|consult|getMovingAverage|twap|timeWeighted|cardinality)\b/i;
const WINDOW_WRITE =
  /\b(setWindow|setTwapWindow|setObservationPeriod|increaseObservationCardinality(?:Next)?|setPeriodSize|window\s*=)\b/;
const PRIVILEGED =
  /\b(onlyOwner|onlyRole|onlyAdmin|onlyGovernance|requiresAuth|governance|timelock|AccessControl)\b/;

function lineOf(source: string, index: number): number {
  return source.slice(0, Math.max(0, index)).split(/\r?\n/).length;
}

function functionsOf(source: string): Array<{ name: string; body: string; start: number }> {
  const out: Array<{ name: string; body: string; start: number }> = [];
  const re =
    /\bfunction\s+([A-Za-z_][\w]*)\s*\([^)]*\)[^{;]*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const start = m.index;
    let depth = 0;
    let i = source.indexOf("{", start);
    if (i < 0) continue;
    for (; i < source.length; i++) {
      const c = source[i];
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          out.push({
            name: m[1]!,
            body: source.slice(start, i + 1),
            start,
          });
          break;
        }
      }
    }
  }
  return out;
}

/**
 * Analyze Solidity source for TWAP observation-window manipulation exposure.
 */
export function detectTwapObservationWindowManipulation(
  code: string,
): TwapDetectorResult {
  const limitations = [
    "single-file textual analysis",
    "inherited modifiers and cross-file ACL not resolved",
  ];
  const findings: TwapFinding[] = [];

  if (!code || typeof code !== "string") {
    return { ruleId: RULE_ID, findings, limitations: [...limitations, "empty or invalid source"] };
  }

  // Strip comments for analysis while preserving approximate line numbers via original index.
  const stripped = code
    .replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");

  const usesTwap = TWAP_READ.test(stripped);
  if (!usesTwap) {
    return { ruleId: RULE_ID, findings, limitations };
  }

  for (const fn of functionsOf(stripped)) {
    const writesWindow = WINDOW_WRITE.test(fn.body);
    if (!writesWindow) continue;
    const gated = PRIVILEGED.test(fn.body);
    // Also check a short lookbehind for modifiers on the signature line.
    const headerEnd = fn.body.indexOf("{");
    const header = headerEnd >= 0 ? fn.body.slice(0, headerEnd) : fn.body;
    const headerGated = PRIVILEGED.test(header);
    if (gated || headerGated) continue;

    // Require that the contract actually consumes TWAP in some function
    findings.push({
      ruleId: RULE_ID,
      severity: "high",
      confidence: "medium",
      line: lineOf(code, fn.start),
      message:
        "Unprivileged path can alter the TWAP observation window or cardinality while the contract consumes pool observations",
      impact:
        "An attacker can shorten the effective observation window so a manipulated spot price dominates the TWAP used for pricing, collateral, or settlement",
      remediation:
        "Gate window/cardinality changes behind governance or a timelock, enforce a minimum window length, and document the observation period assumptions",
      triggerPath: `function ${fn.name}`,
    });
  }

  // Zero/near-zero hardcoded window paired with observe without privileged setter
  if (
    /\b(window|period|periodSize|twapWindow)\s*=\s*(0|1)\b/.test(stripped) &&
    TWAP_READ.test(stripped)
  ) {
    const m = stripped.match(/\b(window|period|periodSize|twapWindow)\s*=\s*(0|1)\b/);
    if (m && m.index !== undefined) {
      // Avoid duplicate if we already flagged a setter
      if (findings.length === 0) {
        findings.push({
          ruleId: RULE_ID,
          severity: "high",
          confidence: "low",
          line: lineOf(code, m.index),
          message:
            "TWAP window is configured to a near-zero length, making the average equivalent to spot price",
          impact:
            "Observation-window manipulation is trivial because the window does not span multiple observations",
          remediation:
            "Use a minimum multi-block / multi-minute window and reject zero-length periods at configuration time",
          triggerPath: "hardcoded-window",
        });
      }
    }
  }

  return { ruleId: RULE_ID, findings, limitations };
}
