import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";

export type RetentionRunStatus =
  | "completed"
  | "partial"
  | "cancelled"
  | "timed_out"
  | "failed";

export type RetryClassification =
  | "none"
  | "retryable"
  | "non_retryable"
  | "budget_exhausted"
  | "cancelled"
  | "timed_out";

export interface TenantArtifactRetentionPolicy {
  /** Base directory for tenant-isolated artifact storage. */
  baseDir: string;
  /** Maximum age in days before an artifact is eligible for deletion. */
  retentionDays: number;
  /** Maximum number of artifacts allowed per tenant. */
  maxArtifactsPerTenant: number;
  /** Maximum total bytes allowed per tenant. */
  maxBytesPerTenant: number;
  /** Maximum number of deletions per run (budget cap). */
  maxDeletionsPerRun: number;
  /** Maximum wall-clock duration in milliseconds for a single run. */
  timeoutMs: number;
}

export interface TenantArtifactRetentionOptions {
  tenantId: string;
  correlationId?: string;
  jobId?: string;
  signal?: AbortSignal;
  nowMs?: number;
  onLog?: (event: RetentionAuditEvent) => void;
}

export interface RetentionAuditEvent {
  timestamp: string;
  level: "info" | "warn" | "error";
  event: string;
  correlationId: string;
  jobId?: string;
  tenantId: string;
  status?: RetentionRunStatus;
  retryClassification?: RetryClassification;
  deletedCount?: number;
  reclaimedBytes?: number;
  errorCode?: string;
}

export interface RetentionRunResult {
  correlationId: string;
  jobId?: string;
  tenantId: string;
  status: RetentionRunStatus;
  retryClassification: RetryClassification;
  deletedCount: number;
  reclaimedBytes: number;
  remainingArtifacts: number;
  remainingBytes: number;
  budgetExhausted: boolean;
  durationMs: number;
  error?: string;
}

const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function validateTenantId(tenantId: string): string {
  if (typeof tenantId !== "string" || tenantId.trim() === "") {
    throw new TenantValidationError("tenantId must be a non-empty string");
  }
  const trimmed = tenantId.trim();
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !TENANT_ID_PATTERN.test(trimmed)
  ) {
    throw new TenantValidationError(
      `Invalid tenantId format: must match ${TENANT_ID_PATTERN.source}`,
    );
  }
  return trimmed;
}

export class TenantValidationError extends Error {
  public readonly code = "INVALID_TENANT_ID";
  constructor(message: string) {
    super(message);
    this.name = "TenantValidationError";
  }
}

export class PolicyValidationError extends Error {
  public readonly code = "INVALID_RETENTION_POLICY";
  constructor(message: string) {
    super(message);
    this.name = "PolicyValidationError";
  }
}

export function validateRetentionPolicy(
  policy: TenantArtifactRetentionPolicy,
): void {
  if (!policy.baseDir || typeof policy.baseDir !== "string") {
    throw new PolicyValidationError("baseDir must be a non-empty string");
  }
  if (!Number.isInteger(policy.retentionDays) || policy.retentionDays < 1) {
    throw new PolicyValidationError("retentionDays must be a positive integer");
  }
  if (
    !Number.isInteger(policy.maxArtifactsPerTenant) ||
    policy.maxArtifactsPerTenant < 1
  ) {
    throw new PolicyValidationError(
      "maxArtifactsPerTenant must be a positive integer",
    );
  }
  if (
    !Number.isInteger(policy.maxBytesPerTenant) ||
    policy.maxBytesPerTenant < 1
  ) {
    throw new PolicyValidationError(
      "maxBytesPerTenant must be a positive integer",
    );
  }
  if (
    !Number.isInteger(policy.maxDeletionsPerRun) ||
    policy.maxDeletionsPerRun < 1
  ) {
    throw new PolicyValidationError(
      "maxDeletionsPerRun must be a positive integer",
    );
  }
  if (!Number.isInteger(policy.timeoutMs) || policy.timeoutMs < 1) {
    throw new PolicyValidationError("timeoutMs must be a positive integer");
  }
}

interface ArtifactEntry {
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export class TenantArtifactRetentionService {
  private readonly policy: TenantArtifactRetentionPolicy;
  private readonly removeFile: (filePath: string) => void;

  constructor(
    policy: TenantArtifactRetentionPolicy,
    removeFile: (filePath: string) => void = (p) =>
      fs.rmSync(p, { force: true }),
  ) {
    validateRetentionPolicy(policy);
    this.policy = { ...policy };
    this.removeFile = removeFile;
  }

  /**
   * Resolves the isolated root directory for a specific tenant.
   */
  public getTenantRoot(tenantId: string): string {
    const safeTenantId = validateTenantId(tenantId);
    const resolvedBase = path.resolve(this.policy.baseDir);
    const tenantRoot = path.resolve(resolvedBase, "tenants", safeTenantId);
    if (!tenantRoot.startsWith(resolvedBase + path.sep)) {
      throw new TenantValidationError("Resolved tenant path escapes baseDir");
    }
    return tenantRoot;
  }

  /**
   * Enforces retention policy (age + per-tenant count/byte quotas) for a single tenant.
   */
  public async enforceRetention(
    options: TenantArtifactRetentionOptions,
  ): Promise<RetentionRunResult> {
    return this.executeBoundedRun(options, (entries, nowMs) => {
      const cutoffMs = nowMs - this.policy.retentionDays * 24 * 60 * 60 * 1000;
      const toDelete: ArtifactEntry[] = [];
      const kept: ArtifactEntry[] = [];

      // Oldest first so quota eviction removes oldest artifacts deterministically
      const sorted = [...entries].sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const entry of sorted) {
        if (entry.mtimeMs < cutoffMs) {
          toDelete.push(entry);
        } else {
          kept.push(entry);
        }
      }

      // Enforce per-tenant count & byte quotas on remaining artifacts
      let totalBytes = kept.reduce((sum, e) => sum + e.sizeBytes, 0);
      while (
        kept.length > this.policy.maxArtifactsPerTenant ||
        totalBytes > this.policy.maxBytesPerTenant
      ) {
        const oldest = kept.shift();
        if (!oldest) break;
        totalBytes -= oldest.sizeBytes;
        toDelete.push(oldest);
      }

      return toDelete;
    });
  }

  /**
   * Deletes all artifacts for a tenant (on-demand erasure).
   */
  public async deleteTenantArtifacts(
    options: TenantArtifactRetentionOptions,
  ): Promise<RetentionRunResult> {
    return this.executeBoundedRun(options, (entries) => entries);
  }

  private async executeBoundedRun(
    options: TenantArtifactRetentionOptions,
    selectForDeletion: (
      entries: ArtifactEntry[],
      nowMs: number,
    ) => ArtifactEntry[],
  ): Promise<RetentionRunResult> {
    const startMs = Date.now();
    const correlationId = options.correlationId || randomUUID();
    const nowMs = options.nowMs ?? startMs;
    const emit = (event: Omit<RetentionAuditEvent, "timestamp" | "correlationId" | "jobId" | "tenantId">) => {
      if (options.onLog) {
        options.onLog({
          timestamp: new Date().toISOString(),
          correlationId,
          jobId: options.jobId,
          tenantId: options.tenantId,
          ...event,
        });
      }
    };

    let tenantRoot: string;
    try {
      tenantRoot = this.getTenantRoot(options.tenantId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit({
        level: "warn",
        event: "retention.validation_failed",
        status: "failed",
        retryClassification: "non_retryable",
        errorCode: "INVALID_TENANT_ID",
      });
      return {
        correlationId,
        jobId: options.jobId,
        tenantId: options.tenantId,
        status: "failed",
        retryClassification: "non_retryable",
        deletedCount: 0,
        reclaimedBytes: 0,
        remainingArtifacts: 0,
        remainingBytes: 0,
        budgetExhausted: false,
        durationMs: Date.now() - startMs,
        error: message,
      };
    }

    if (options.signal?.aborted) {
      emit({
        level: "warn",
        event: "retention.cancelled",
        status: "cancelled",
        retryClassification: "cancelled",
      });
      return {
        correlationId,
        jobId: options.jobId,
        tenantId: options.tenantId,
        status: "cancelled",
        retryClassification: "cancelled",
        deletedCount: 0,
        reclaimedBytes: 0,
        remainingArtifacts: 0,
        remainingBytes: 0,
        budgetExhausted: false,
        durationMs: Date.now() - startMs,
        error: "Operation cancelled before start",
      };
    }

    let entries: ArtifactEntry[] = [];
    try {
      if (fs.existsSync(tenantRoot)) {
        entries = this.collectArtifacts(tenantRoot);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit({
        level: "error",
        event: "retention.scan_failed",
        status: "failed",
        retryClassification: "retryable",
        errorCode: "STORAGE_SCAN_ERROR",
      });
      return {
        correlationId,
        jobId: options.jobId,
        tenantId: options.tenantId,
        status: "failed",
        retryClassification: "retryable",
        deletedCount: 0,
        reclaimedBytes: 0,
        remainingArtifacts: 0,
        remainingBytes: 0,
        budgetExhausted: false,
        durationMs: Date.now() - startMs,
        error: message,
      };
    }

    const candidates = selectForDeletion(entries, nowMs);
    const totalBytesBefore = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
    let deletedCount = 0;
    let reclaimedBytes = 0;
    let budgetExhausted = false;

    for (const candidate of candidates) {
      if (options.signal?.aborted) {
        emit({
          level: "warn",
          event: "retention.cancelled",
          status: "cancelled",
          retryClassification: "cancelled",
          deletedCount,
          reclaimedBytes,
        });
        return {
          correlationId,
          jobId: options.jobId,
          tenantId: options.tenantId,
          status: "cancelled",
          retryClassification: "cancelled",
          deletedCount,
          reclaimedBytes,
          remainingArtifacts: entries.length - deletedCount,
          remainingBytes: Math.max(0, totalBytesBefore - reclaimedBytes),
          budgetExhausted: false,
          durationMs: Date.now() - startMs,
          error: "Operation cancelled during execution",
        };
      }

      if (Date.now() - startMs >= this.policy.timeoutMs) {
        emit({
          level: "warn",
          event: "retention.timed_out",
          status: "timed_out",
          retryClassification: "timed_out",
          deletedCount,
          reclaimedBytes,
        });
        return {
          correlationId,
          jobId: options.jobId,
          tenantId: options.tenantId,
          status: "timed_out",
          retryClassification: "timed_out",
          deletedCount,
          reclaimedBytes,
          remainingArtifacts: entries.length - deletedCount,
          remainingBytes: Math.max(0, totalBytesBefore - reclaimedBytes),
          budgetExhausted: false,
          durationMs: Date.now() - startMs,
          error: `Retention run exceeded timeoutMs (${this.policy.timeoutMs}ms)`,
        };
      }

      if (deletedCount >= this.policy.maxDeletionsPerRun) {
        budgetExhausted = true;
        break;
      }

      try {
        // Idempotent delete: ignore ENOENT if already removed by a concurrent/prior run
        this.removeFile(candidate.filePath);
        deletedCount++;
        reclaimedBytes += candidate.sizeBytes;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        emit({
          level: "error",
          event: "retention.delete_failed",
          status: "failed",
          retryClassification: "retryable",
          deletedCount,
          reclaimedBytes,
          errorCode: "STORAGE_DELETE_ERROR",
        });
        return {
          correlationId,
          jobId: options.jobId,
          tenantId: options.tenantId,
          status: "failed",
          retryClassification: "retryable",
          deletedCount,
          reclaimedBytes,
          remainingArtifacts: entries.length - deletedCount,
          remainingBytes: Math.max(0, totalBytesBefore - reclaimedBytes),
          budgetExhausted: false,
          durationMs: Date.now() - startMs,
          error: message,
        };
      }
    }

    const status: RetentionRunStatus = budgetExhausted ? "partial" : "completed";
    const retryClassification: RetryClassification = budgetExhausted
      ? "budget_exhausted"
      : "none";

    emit({
      level: "info",
      event: "retention.completed",
      status,
      retryClassification,
      deletedCount,
      reclaimedBytes,
    });

    return {
      correlationId,
      jobId: options.jobId,
      tenantId: options.tenantId,
      status,
      retryClassification,
      deletedCount,
      reclaimedBytes,
      remainingArtifacts: entries.length - deletedCount,
      remainingBytes: Math.max(0, totalBytesBefore - reclaimedBytes),
      budgetExhausted,
      durationMs: Date.now() - startMs,
    };
  }

  private collectArtifacts(dir: string): ArtifactEntry[] {
    const results: ArtifactEntry[] = [];
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of items) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        results.push(...this.collectArtifacts(fullPath));
      } else if (item.isFile()) {
        const stat = fs.statSync(fullPath);
        results.push({
          filePath: fullPath,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
    return results;
  }
}
