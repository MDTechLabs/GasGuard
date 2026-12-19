import type { Finding } from "./analyzer-interface";

/**
 * Partial analysis result recovery after noncritical rule failure (#1560).
 *
 * Integrates with the analyzer lifecycle in `libs/engine/core` so that a
 * failing noncritical rule degrades to a structured diagnostic while preserving
 * findings from all rules that succeeded. Critical rule failures are never
 * masked and surface explicitly.
 */

export type RuleCriticality = "critical" | "noncritical";

export type RuleFailureKind =
  | "error"
  | "timeout"
  | "cancelled"
  | "malformed_input"
  | "infrastructure";

export type RetryClassification = "retryable" | "non_retryable";

export interface RuleRecoveryDiagnostic {
  ruleId: string;
  criticality: RuleCriticality;
  kind: RuleFailureKind;
  retryClassification: RetryClassification;
  attempts: number;
  elapsedMs: number;
  message: string;
  correlationId?: string;
}

export interface RecoveryLimits {
  /** Per-rule wall-clock budget in milliseconds. */
  ruleTimeoutMs: number;
  /** Maximum findings a single rule may contribute. */
  maxFindingsPerRule: number;
  /** Maximum total findings across all rules in a run. */
  maxTotalFindings: number;
  /** Maximum retry attempts for retryable failures (0 = no retries). */
  maxRetries: number;
}

export const DEFAULT_RECOVERY_LIMITS: RecoveryLimits = {
  ruleTimeoutMs: 10_000,
  maxFindingsPerRule: 2_000,
  maxTotalFindings: 10_000,
  maxRetries: 1,
};

export interface RecoverableRule {
  ruleId: string;
  criticality?: RuleCriticality;
  execute: (signal?: AbortSignal) => Promise<readonly Finding[]> | readonly Finding[];
}

export interface PartialRecoveryOptions {
  limits?: Partial<RecoveryLimits>;
  signal?: AbortSignal;
  correlationId?: string;
  now?: () => number;
  onDiagnostic?: (diagnostic: RuleRecoveryDiagnostic) => void;
}

export interface PartialRecoveryResult {
  findings: Finding[];
  diagnostics: RuleRecoveryDiagnostic[];
  /** True when any rule failed, timed out, or was cancelled. */
  incomplete: boolean;
  /** True when a critical rule failed (must not be masked). */
  criticalFailure: boolean;
  rulesExecuted: number;
  rulesSucceeded: number;
  rulesFailed: number;
}

const SECRET_PATTERNS: RegExp[] = [
  /ghp_[A-Za-z0-9]{10,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /Bearer\s+[A-Za-z0-9._\-]+/gi,
  /(?:api[_-]?key|token|secret|password|private[_-]?key)\s*[:=]\s*['"]?[^\s'"]+/gi,
];

/**
 * Redacts potential secrets/tokens and bounds message length so logs and
 * diagnostics never leak credentials or large source contents.
 */
export function sanitizeDiagnosticMessage(raw: string, maxLength = 300): string {
  let sanitized = raw;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, maxLength)}…[truncated]`;
  }
  return sanitized;
}

export function classifyRuleFailure(
  error: unknown,
  explicitKind?: RuleFailureKind,
): { kind: RuleFailureKind; retryClassification: RetryClassification } {
  if (explicitKind === "timeout") {
    return { kind: "timeout", retryClassification: "retryable" };
  }
  if (explicitKind === "cancelled") {
    return { kind: "cancelled", retryClassification: "non_retryable" };
  }
  if (explicitKind === "malformed_input") {
    return { kind: "malformed_input", retryClassification: "non_retryable" };
  }
  if (explicitKind === "infrastructure") {
    return { kind: "infrastructure", retryClassification: "retryable" };
  }

  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (msg.includes("econnrefused") || msg.includes("etimedout") || msg.includes("enotfound") || msg.includes("infrastructure")) {
    return { kind: "infrastructure", retryClassification: "retryable" };
  }
  if (msg.includes("malformed") || msg.includes("syntaxerror") || msg.includes("unexpected token") || msg.includes("parse error")) {
    return { kind: "malformed_input", retryClassification: "non_retryable" };
  }
  if (msg.includes("abort") || msg.includes("cancel")) {
    return { kind: "cancelled", retryClassification: "non_retryable" };
  }
  return { kind: "error", retryClassification: "non_retryable" };
}

/**
 * Deterministically deduplicates findings so retries cannot duplicate
 * persisted results.
 */
export function deduplicateFindings(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const unique: Finding[] = [];
  for (const f of findings) {
    const key = `${f.ruleId}|${f.location.file}|${f.location.startLine}|${f.location.endLine}|${f.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(f);
    }
  }
  return unique;
}

async function executeWithRuleTimeout(
  rule: RecoverableRule,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<readonly Finding[]> {
  if (signal?.aborted) {
    throw new Error("Analysis cancelled");
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RuleTimeoutError(rule.ruleId, timeoutMs));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    const workPromise = Promise.resolve(rule.execute(signal));
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class RuleTimeoutError extends Error {
  constructor(ruleId: string, timeoutMs: number) {
    super(`Rule "${ruleId}" exceeded its ${timeoutMs}ms budget`);
    this.name = "RuleTimeoutError";
  }
}

/**
 * Executes a list of rules with partial-result recovery for noncritical rules.
 */
export async function runRulesWithRecovery(
  rules: readonly RecoverableRule[],
  options: PartialRecoveryOptions = {},
): Promise<PartialRecoveryResult> {
  const limits: RecoveryLimits = {
    ...DEFAULT_RECOVERY_LIMITS,
    ...options.limits,
  };
  const now = options.now ?? (() => Date.now());
  const collected: Finding[] = [];
  const diagnostics: RuleRecoveryDiagnostic[] = [];

  let rulesExecuted = 0;
  let rulesSucceeded = 0;
  let rulesFailed = 0;
  let criticalFailure = false;

  for (const rule of rules) {
    if (options.signal?.aborted) {
      const diag: RuleRecoveryDiagnostic = {
        ruleId: rule.ruleId,
        criticality: rule.criticality ?? "noncritical",
        kind: "cancelled",
        retryClassification: "non_retryable",
        attempts: 0,
        elapsedMs: 0,
        message: "Rule skipped due to analysis cancellation",
        correlationId: options.correlationId,
      };
      diagnostics.push(diag);
      options.onDiagnostic?.(diag);
      rulesFailed++;
      break;
    }

    if (collected.length >= limits.maxTotalFindings) {
      break;
    }

    const criticality: RuleCriticality = rule.criticality ?? "noncritical";
    const started = now();
    let attempts = 0;
    let succeeded = false;
    let lastError: unknown;
    let lastKind: RuleFailureKind | undefined;

    while (attempts <= limits.maxRetries) {
      attempts++;
      try {
        const rawFindings = await executeWithRuleTimeout(
          rule,
          limits.ruleTimeoutMs,
          options.signal,
        );
        if (!Array.isArray(rawFindings)) {
          lastKind = "malformed_input";
          throw new Error(`Rule "${rule.ruleId}" returned non-array output`);
        }

        const bounded = rawFindings.slice(0, limits.maxFindingsPerRule);
        const remainingCapacity = limits.maxTotalFindings - collected.length;
        collected.push(...bounded.slice(0, remainingCapacity));
        succeeded = true;
        break;
      } catch (err) {
        lastError = err;
        if (err instanceof RuleTimeoutError) {
          lastKind = "timeout";
        } else if (options.signal?.aborted) {
          lastKind = "cancelled";
        }
        const { retryClassification } = classifyRuleFailure(err, lastKind);
        if (retryClassification !== "retryable" || attempts > limits.maxRetries) {
          break;
        }
      }
    }

    rulesExecuted++;
    if (succeeded) {
      rulesSucceeded++;
    } else {
      rulesFailed++;
      const { kind, retryClassification } = classifyRuleFailure(lastError, lastKind);
      const rawMessage =
        lastError instanceof Error ? lastError.message : String(lastError);
      const diag: RuleRecoveryDiagnostic = {
        ruleId: rule.ruleId,
        criticality,
        kind,
        retryClassification,
        attempts,
        elapsedMs: now() - started,
        message: sanitizeDiagnosticMessage(rawMessage),
        correlationId: options.correlationId,
      };
      diagnostics.push(diag);
      options.onDiagnostic?.(diag);

      if (criticality === "critical") {
        criticalFailure = true;
        break;
      }
    }
  }

  return {
    findings: deduplicateFindings(collected),
    diagnostics,
    incomplete: diagnostics.length > 0,
    criticalFailure,
    rulesExecuted,
    rulesSucceeded,
    rulesFailed,
  };
}
