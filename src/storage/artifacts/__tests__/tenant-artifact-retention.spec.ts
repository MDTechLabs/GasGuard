import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  PolicyValidationError,
  RetentionAuditEvent,
  TenantArtifactRetentionService,
  TenantValidationError,
  validateTenantId,
} from "../tenant-artifact-retention";

describe("TenantArtifactRetentionService", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gasguard-tenant-ret-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeTenantArtifact(
    tenantId: string,
    relPath: string,
    content: string,
    ageDays = 0,
  ): string {
    const filePath = path.join(tempDir, "tenants", tenantId, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    if (ageDays > 0) {
      const mtime = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
      fs.utimesSync(filePath, mtime, mtime);
    }
    return filePath;
  }

  it("enforces retention only for the target tenant and leaves other tenants untouched", async () => {
    const service = new TenantArtifactRetentionService({
      baseDir: tempDir,
      retentionDays: 30,
      maxArtifactsPerTenant: 10,
      maxBytesPerTenant: 1024 * 1024,
      maxDeletionsPerRun: 50,
      timeoutMs: 5000,
    });

    const expiredA = writeTenantArtifact("tenant-a", "c1/old.json", "old-secret-source", 45);
    const freshA = writeTenantArtifact("tenant-a", "c1/new.json", "new-secret-source", 5);
    const expiredB = writeTenantArtifact("tenant-b", "c1/old.json", "tenant-b-data", 45);

    const logs: RetentionAuditEvent[] = [];
    const result = await service.enforceRetention({
      tenantId: "tenant-a",
      correlationId: "corr-123",
      jobId: "job-456",
      onLog: (e) => logs.push(e),
    });

    expect(result.status).toBe("completed");
    expect(result.retryClassification).toBe("none");
    expect(result.deletedCount).toBe(1);
    expect(result.remainingArtifacts).toBe(1);
    expect(fs.existsSync(expiredA)).toBe(false);
    expect(fs.existsSync(freshA)).toBe(true);
    expect(fs.existsSync(expiredB)).toBe(true);

    // Logs include correlation data and exclude source contents
    expect(logs.length).toBe(1);
    expect(logs[0].correlationId).toBe("corr-123");
    expect(logs[0].jobId).toBe("job-456");
    expect(JSON.stringify(logs)).not.toContain("old-secret-source");
  });

  it("enforces per-tenant deletion budget and supports idempotent retries", async () => {
    const service = new TenantArtifactRetentionService({
      baseDir: tempDir,
      retentionDays: 30,
      maxArtifactsPerTenant: 10,
      maxBytesPerTenant: 1024 * 1024,
      maxDeletionsPerRun: 2,
      timeoutMs: 5000,
    });

    writeTenantArtifact("tenant-a", "a1.json", "1", 40);
    writeTenantArtifact("tenant-a", "a2.json", "2", 40);
    writeTenantArtifact("tenant-a", "a3.json", "3", 40);

    const first = await service.enforceRetention({ tenantId: "tenant-a" });
    expect(first.status).toBe("partial");
    expect(first.retryClassification).toBe("budget_exhausted");
    expect(first.budgetExhausted).toBe(true);
    expect(first.deletedCount).toBe(2);
    expect(first.remainingArtifacts).toBe(1);

    const second = await service.enforceRetention({ tenantId: "tenant-a" });
    expect(second.status).toBe("completed");
    expect(second.deletedCount).toBe(1);
    expect(second.remainingArtifacts).toBe(0);

    // Third retry is a no-op
    const third = await service.enforceRetention({ tenantId: "tenant-a" });
    expect(third.status).toBe("completed");
    expect(third.deletedCount).toBe(0);
  });

  it("handles AbortSignal cancellation before and during execution", async () => {
    const service = new TenantArtifactRetentionService({
      baseDir: tempDir,
      retentionDays: 30,
      maxArtifactsPerTenant: 10,
      maxBytesPerTenant: 1024 * 1024,
      maxDeletionsPerRun: 10,
      timeoutMs: 5000,
    });

    writeTenantArtifact("tenant-a", "a1.json", "data", 40);
    const controller = new AbortController();
    controller.abort();

    const result = await service.enforceRetention({
      tenantId: "tenant-a",
      signal: controller.signal,
    });

    expect(result.status).toBe("cancelled");
    expect(result.retryClassification).toBe("cancelled");
    expect(result.deletedCount).toBe(0);
  });

  it("handles timeout at the job boundary", async () => {
    const service = new TenantArtifactRetentionService({
      baseDir: tempDir,
      retentionDays: 30,
      maxArtifactsPerTenant: 10,
      maxBytesPerTenant: 1024 * 1024,
      maxDeletionsPerRun: 10,
      timeoutMs: 1,
    });

    writeTenantArtifact("tenant-a", "a1.json", "data", 40);
    const realNow = Date.now();
    const nowSpy = jest.spyOn(Date, "now");
    nowSpy
      .mockReturnValueOnce(1000) // startMs
      .mockReturnValue(2000); // timeout check

    const result = await service.enforceRetention({
      tenantId: "tenant-a",
      nowMs: realNow,
    });
    nowSpy.mockRestore();

    expect(result.status).toBe("timed_out");
    expect(result.retryClassification).toBe("timed_out");
  });

  it("rejects malformed tenantId and invalid policy", async () => {
    expect(() =>
      new TenantArtifactRetentionService({
        baseDir: tempDir,
        retentionDays: 0,
        maxArtifactsPerTenant: 1,
        maxBytesPerTenant: 1,
        maxDeletionsPerRun: 1,
        timeoutMs: 1,
      }),
    ).toThrow(PolicyValidationError);

    expect(() => validateTenantId("../etc/passwd")).toThrow(TenantValidationError);
    expect(() => validateTenantId("")).toThrow(TenantValidationError);

    const service = new TenantArtifactRetentionService({
      baseDir: tempDir,
      retentionDays: 30,
      maxArtifactsPerTenant: 10,
      maxBytesPerTenant: 1024,
      maxDeletionsPerRun: 10,
      timeoutMs: 5000,
    });

    const result = await service.deleteTenantArtifacts({ tenantId: "../escape" });
    expect(result.status).toBe("failed");
    expect(result.retryClassification).toBe("non_retryable");
  });

  it("classifies infrastructure I/O failures as retryable", async () => {
    const service = new TenantArtifactRetentionService(
      {
        baseDir: tempDir,
        retentionDays: 30,
        maxArtifactsPerTenant: 10,
        maxBytesPerTenant: 1024,
        maxDeletionsPerRun: 10,
        timeoutMs: 5000,
      },
      () => {
        throw new Error("EIO: disk error");
      },
    );

    writeTenantArtifact("tenant-a", "a1.json", "data", 40);

    const result = await service.deleteTenantArtifacts({ tenantId: "tenant-a" });

    expect(result.status).toBe("failed");
    expect(result.retryClassification).toBe("retryable");
    expect(result.error).toContain("EIO");
  });
});
