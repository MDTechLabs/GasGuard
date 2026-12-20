/**
 * Protocol-aware detectors for issues #1486-#1489.
 *
 * Each detector works on sanitized Solidity source text and reports only when
 * the unsafe precondition is supported by evidence in the function body.
 */
import { DetectorResult, buildResult, extractFunctions, failedResult, validateSource } from "../_shared/solidity-source";

const RULES = {
  forwarder: "access-control-forwarder-context",
  msgSender: "access-control-msg-sender-inheritance",
  chainId: "signatures-missing-chain-id",
  timestamp: "time-unsafe-timestamp-deadline",
} as const;

function analyze(code: string, rule: string, test: (body: string) => boolean, why: string, suggestion: string): DetectorResult {
  const v = validateSource(code);
  if (!v.ok) return failedResult(rule, v.diagnostics, ["single-file textual analysis"], suggestion);
  const findings = [];
  for (const fn of extractFunctions(v.clean)) {
    if (test(fn.body)) {
      findings.push({
        ruleId: rule,
        severity: "medium" as const,
        confidence: "medium" as const,
        line: fn.line ?? 1,
        message: why,
        suggestion,
      });
    }
  }
  return buildResult(rule, findings, [], ["single-file textual analysis"], suggestion);
}

/** #1486: context not forwarded through nested calls. */
export function detectForwarderContext(code: string): DetectorResult {
  return analyze(
    code,
    RULES.forwarder,
    (body) => /_msgSender\s*\(/.test(body) && /\.call\s*\(|\.delegatecall\s*\(/.test(body) && !/_msgSender\s*\([^)]*\)\s*[,)]/.test(body.replace(/_msgSender\s*\(\s*\)/, "")),
    "_msgSender is used in a function that performs nested calls without forwarding the forwarder context",
    "Pass the authenticated sender explicitly to nested calls or use a context-forwarding base consistently.",
  );
}

/** #1487: _msgSender overridden incorrectly in an inherited contract. */
export function detectMsgSenderOverride(code: string): DetectorResult {
  return analyze(
    code,
    RULES.msgSender,
    (body) => /function\s+_msgSender\s*\(/.test(body) && /msg\.sender/.test(body) && !/super\._msgSender/.test(body),
    "_msgSender override returns msg.sender directly, which breaks meta-transaction context",
    "Delegate to super._msgSender or return the stored forwarder context.",
  );
}

/** #1488: signed payloads without a chain-id check. */
export function detectMissingChainId(code: string): DetectorResult {
  return analyze(
    code,
    RULES.chainId,
    (body) => /keccak256|ECDSA\.recover|\.recover\s*\(/.test(body) && !/chainid\s*\(\s*\)|block\.chainid|CIP-155|\bv\s*==\s*(?:27|28|37|38)/i.test(body),
    "signature verification does not bind the digest to the chain id",
    "Include block.chainid in the EIP-712 domain or verify the recovery value against the expected chain.",
  );
}

/** #1489: block.timestamp used as a critical deadline without tolerance. */
export function detectUnsafeTimestampDeadline(code: string): DetectorResult {
  return analyze(
    code,
    RULES.timestamp,
    (body) => /block\.timestamp/.test(body) && /(?:deadline|expiry|expires|auction)/i.test(body) && !/(?:GRACE|PERCENT|tolerance|slippage|BUFFER)/i.test(body),
    "block.timestamp drives a critical deadline with no tolerance for proposer manipulation",
    "Use a grace window or an oracle-provided time source for critical deadlines.",
  );
}
