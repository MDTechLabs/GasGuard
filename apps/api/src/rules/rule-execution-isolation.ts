/**
 * Rule execution isolation boundaries (#1157).
 *
 * Each rule runs inside a boundary that caps its blast radius: a rule that
 * throws, or that overruns its wall-clock budget, is reported as an isolated
 * failure and the remaining rules still run. Findings from a rule that
 * overran are discarded rather than published, so a stuck rule cannot emit a
 * partial result set.
 *
 * The isolator owns no timers and no I/O; the clock is injected so behaviour is
 * deterministic in tests.
 */

export interface RuleIsolationLimits {
  /** Maximum findings a single rule may contribute. */
  maxFindings: number;
  /** Wall-clock budget for one rule, in milliseconds. */
  budgetMs: number;
  /** Optional hard timeout at the async/job boundary, in milliseconds. */
  hardTimeoutMs?: number;
  /** Maximum retry attempts for retryable rule failures. */
  maxRetries?: number;
}

export type RuleIsolationReason =
  | "error"
  | "budget_exceeded"
  | "hard_timeout"
  | "cancelled";

export type TimeoutClassification =
  | "none"
  | "soft_timeout"
  | "hard_timeout"
  | "cancelled";

export type RuleRetryClassification =
  | "none"
  | "retryable"
  | "non_retryable"
  | "cancelled";

export interface RuleExecutionLogEvent {
  timestamp: string;
  level: "info" | "warn" | "error";
  event: string;
  correlationId: string;
  ruleId: string;
  status: "ok" | "failed";
  timeoutClassification: TimeoutClassification;
  retryClassification: RuleRetryClassification;
  durationMs: number;
  attempt: number;
}

export interface RuleAsyncOptions {
  correlationId?: string;
  signal?: AbortSignal;
  onLog?: (event: RuleExecutionLogEvent) => void;
}

export type RuleOutcome<T> =
  | {
      ruleId: string;
      status: "ok";
      findings: T[];
      durationMs: number;
      timeoutClassification?: TimeoutClassification;
      retryClassification?: RuleRetryClassification;
      attempts?: number;
      correlationId?: string;
    }
  | {
      ruleId: string;
      status: "failed";
      reason: RuleIsolationReason;
      message: string;
      durationMs: number;
      timeoutClassification?: TimeoutClassification;
      retryClassification?: RuleRetryClassification;
      attempts?: number;
      correlationId?: string;
    };

export const DEFAULT_RULE_ISOLATION_LIMITS: RuleIsolationLimits = {
  maxFindings: 5_000,
  budgetMs: 30_000,
};

export class RuleExecutionIsolator {
  private readonly limits: RuleIsolationLimits;
  private readonly clock: () => number;

  constructor(limits: Partial<RuleIsolationLimits> = {}, clock: () => number = Date.now) {
    this.limits = { ...DEFAULT_RULE_ISOLATION_LIMITS, ...limits };
    validateLimits(this.limits);
    this.clock = clock;
  }

  /**
   * Run one rule inside its isolation boundary.
   *
   * `execute` must be synchronous and side-effect free; anything it throws is
   * caught and converted into a failed outcome for that rule only.
   */
  run<T>(ruleId: string, execute: () => readonly T[]): RuleOutcome<T> {
    requireNonEmpty(ruleId, "ruleId");
    const startedAt = this.clock();

    try {
      const findings = [...execute()].slice(0, this.limits.maxFindings);
      const durationMs = this.clock() - startedAt;

      if (durationMs > this.limits.budgetMs) {
        return {
          ruleId,
          status: "failed",
          reason: "budget_exceeded",
          message: `rule ${ruleId} exceeded its ${this.limits.budgetMs}ms budget`,
          durationMs,
          timeoutClassification: "soft_timeout",
          retryClassification: "non_retryable",
        };
      }

      return {
        ruleId,
        status: "ok",
        findings,
        durationMs,
        timeoutClassification: "none",
        retryClassification: "none",
      };
    } catch (error) {
      return {
        ruleId,
        status: "failed",
        reason: "error",
        message: error instanceof Error ? error.message : "rule failed",
        durationMs: this.clock() - startedAt,
        timeoutClassification: "none",
        retryClassification: "non_retryable",
      };
    }
  }

  /**
   * Run one async rule inside a deterministic timeout/cancellation boundary
   * with bounded retries (never exceeding `maxRetries` or duplicating findings).
   */
  async runAsync<T>(
    ruleId: string,
    execute: (signal?: AbortSignal) => Promise<readonly T[]> | readonly T[],
    options: RuleAsyncOptions = {},
  ): Promise<RuleOutcome<T>> {
    requireNonEmpty(ruleId, "ruleId");
    const correlationId = options.correlationId || `${ruleId}-${this.clock()}`;
    const maxRetries = this.limits.maxRetries ?? 0;
    const hardTimeoutMs = this.limits.hardTimeoutMs ?? this.limits.budgetMs;

    let lastOutcome: RuleOutcome<T> | undefined;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      if (options.signal?.aborted) {
        const outcome: RuleOutcome<T> = {
          ruleId,
          status: "failed",
          reason: "cancelled",
          message: `rule ${ruleId} cancelled`,
          durationMs: 0,
          timeoutClassification: "cancelled",
          retryClassification: "cancelled",
          attempts: attempt - 1,
          correlationId,
        };
        this.emitLog(options.onLog, {
          level: "warn",
          event: "rule.cancelled",
          correlationId,
          ruleId,
          status: "failed",
          timeoutClassification: "cancelled",
          retryClassification: "cancelled",
          durationMs: 0,
          attempt: attempt - 1,
        });
        return outcome;
      }

      const startedAt = this.clock();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const resultPromise = Promise.resolve(execute(options.signal));
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new HardTimeoutError(ruleId, hardTimeoutMs));
          }, hardTimeoutMs);
        });

        const rawFindings = await Promise.race([resultPromise, timeoutPromise]);
        if (timer) clearTimeout(timer);

        const durationMs = this.clock() - startedAt;
        const findings = [...rawFindings].slice(0, this.limits.maxFindings);

        if (durationMs > this.limits.budgetMs) {
          lastOutcome = {
            ruleId,
            status: "failed",
            reason: "budget_exceeded",
            message: `rule ${ruleId} exceeded its ${this.limits.budgetMs}ms budget`,
            durationMs,
            timeoutClassification: "soft_timeout",
            retryClassification: "non_retryable",
            attempts: attempt,
            correlationId,
          };
          this.emitLog(options.onLog, {
            level: "warn",
            event: "rule.soft_timeout",
            correlationId,
            ruleId,
            status: "failed",
            timeoutClassification: "soft_timeout",
            retryClassification: "non_retryable",
            durationMs,
            attempt,
          });
          return lastOutcome;
        }

        this.emitLog(options.onLog, {
          level: "info",
          event: "rule.completed",
          correlationId,
          ruleId,
          status: "ok",
          timeoutClassification: "none",
          retryClassification: "none",
          durationMs,
          attempt,
        });

        return {
          ruleId,
          status: "ok",
          findings,
          durationMs,
          timeoutClassification: "none",
          retryClassification: "none",
          attempts: attempt,
          correlationId,
        };
      } catch (error) {
        if (timer) clearTimeout(timer);
        const durationMs = this.clock() - startedAt;

        if (error instanceof HardTimeoutError) {
          lastOutcome = {
            ruleId,
            status: "failed",
            reason: "hard_timeout",
            message: error.message,
            durationMs,
            timeoutClassification: "hard_timeout",
            retryClassification: "retryable",
            attempts: attempt,
            correlationId,
          };
          this.emitLog(options.onLog, {
            level: "error",
            event: "rule.hard_timeout",
            correlationId,
            ruleId,
            status: "failed",
            timeoutClassification: "hard_timeout",
            retryClassification: "retryable",
            durationMs,
            attempt,
          });
          if (attempt <= maxRetries) {
            continue;
          }
          return lastOutcome;
        }

        lastOutcome = {
          ruleId,
          status: "failed",
          reason: "error",
          message: error instanceof Error ? error.message : "rule failed",
          durationMs,
          timeoutClassification: "none",
          retryClassification: "non_retryable",
          attempts: attempt,
          correlationId,
        };
        this.emitLog(options.onLog, {
          level: "error",
          event: "rule.error",
          correlationId,
          ruleId,
          status: "failed",
          timeoutClassification: "none",
          retryClassification: "non_retryable",
          durationMs,
          attempt,
        });
        return lastOutcome;
      }
    }

    return lastOutcome!;
  }

  private emitLog(
    onLog: ((event: RuleExecutionLogEvent) => void) | undefined,
    event: Omit<RuleExecutionLogEvent, "timestamp">,
  ): void {
    if (onLog) {
      onLog({
        timestamp: new Date().toISOString(),
        ...event,
      });
    }
  }

  /** Run every rule, preserving the supplied order. */
  runAll<T>(
    rules: ReadonlyArray<{ ruleId: string; execute: () => readonly T[] }>,
  ): Array<RuleOutcome<T>> {
    return rules.map((rule) => this.run(rule.ruleId, rule.execute));
  }
}

class HardTimeoutError extends Error {
  constructor(ruleId: string, timeoutMs: number) {
    super(`rule ${ruleId} hit hard timeout after ${timeoutMs}ms`);
    this.name = "HardTimeoutError";
  }
}

function validateLimits(limits: RuleIsolationLimits): void {
  const requiredKeys: Array<keyof RuleIsolationLimits> = [
    "maxFindings",
    "budgetMs",
  ];
  for (const key of requiredKeys) {
    const value = limits[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new RangeError(`rule isolation ${key} must be a positive integer`);
    }
  }
  if (
    limits.hardTimeoutMs !== undefined &&
    (!Number.isInteger(limits.hardTimeoutMs) || limits.hardTimeoutMs <= 0)
  ) {
    throw new RangeError(
      "rule isolation hardTimeoutMs must be a positive integer",
    );
  }
  if (
    limits.maxRetries !== undefined &&
    (!Number.isInteger(limits.maxRetries) || limits.maxRetries < 0)
  ) {
    throw new RangeError(
      "rule isolation maxRetries must be a non-negative integer",
    );
  }
}

function requireNonEmpty(value: unknown, field: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}
