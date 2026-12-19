import { Severity, type Finding } from "./analyzer-interface";
import {
  classifyRuleFailure,
  deduplicateFindings,
  runRulesWithRecovery,
  sanitizeDiagnosticMessage,
  type RecoverableRule,
  type RuleRecoveryDiagnostic,
} from "./partial-recovery";

const makeFinding = (ruleId: string, line = 1): Finding => ({
  ruleId,
  message: `Issue from ${ruleId}`,
  severity: Severity.MEDIUM,
  location: { file: "contracts/Vault.sol", startLine: line, endLine: line },
});

describe("partial-recovery (#1560)", () => {
  it("returns all findings with incomplete=false when all rules succeed", async () => {
    const rules: RecoverableRule[] = [
      { ruleId: "r-1", execute: () => [makeFinding("r-1", 10)] },
      { ruleId: "r-2", execute: async () => [makeFinding("r-2", 20)] },
    ];

    const res = await runRulesWithRecovery(rules, { correlationId: "scan-1" });
    expect(res.incomplete).toBe(false);
    expect(res.criticalFailure).toBe(false);
    expect(res.findings).toHaveLength(2);
    expect(res.diagnostics).toHaveLength(0);
    expect(res.rulesSucceeded).toBe(2);
    expect(res.rulesFailed).toBe(0);
  });

  it("recovers partial results when a noncritical rule throws", async () => {
    const logged: RuleRecoveryDiagnostic[] = [];
    const rules: RecoverableRule[] = [
      { ruleId: "r-1", criticality: "noncritical", execute: () => [makeFinding("r-1", 1)] },
      {
        ruleId: "r-bad",
        criticality: "noncritical",
        execute: () => {
          throw new Error("unexpected AST node");
        },
      },
      { ruleId: "r-2", criticality: "noncritical", execute: () => [makeFinding("r-2", 2)] },
    ];

    const res = await runRulesWithRecovery(rules, {
      correlationId: "scan-2",
      onDiagnostic: (d) => logged.push(d),
    });

    expect(res.incomplete).toBe(true);
    expect(res.criticalFailure).toBe(false);
    expect(res.findings.map((f) => f.ruleId)).toEqual(["r-1", "r-2"]);
    expect(res.diagnostics).toHaveLength(1);
    expect(res.diagnostics[0]).toMatchObject({
      ruleId: "r-bad",
      criticality: "noncritical",
      kind: "error",
      retryClassification: "non_retryable",
      correlationId: "scan-2",
    });
    expect(logged).toHaveLength(1);
  });

  it("does not mask critical rule failures and halts subsequent rules", async () => {
    const rules: RecoverableRule[] = [
      { ruleId: "r-1", criticality: "noncritical", execute: () => [makeFinding("r-1")] },
      {
        ruleId: "sec-critical",
        criticality: "critical",
        execute: () => {
          throw new Error("critical security check failed");
        },
      },
      { ruleId: "r-3", criticality: "noncritical", execute: () => [makeFinding("r-3")] },
    ];

    const res = await runRulesWithRecovery(rules);
    expect(res.incomplete).toBe(true);
    expect(res.criticalFailure).toBe(true);
    expect(res.findings.map((f) => f.ruleId)).toEqual(["r-1"]);
    expect(res.rulesExecuted).toBe(2);
    expect(res.diagnostics[0].criticality).toBe("critical");
  });

  it("handles rule timeout with bounded retry", async () => {
    let calls = 0;
    const rules: RecoverableRule[] = [
      {
        ruleId: "r-slow",
        execute: () =>
          new Promise((resolve) => {
            calls++;
            setTimeout(() => resolve([makeFinding("r-slow")]), 200);
          }),
      },
      { ruleId: "r-fast", execute: () => [makeFinding("r-fast")] },
    ];

    const res = await runRulesWithRecovery(rules, {
      limits: { ruleTimeoutMs: 20, maxRetries: 1 },
    });

    expect(calls).toBe(2); // 1 initial + 1 retry
    expect(res.incomplete).toBe(true);
    expect(res.findings.map((f) => f.ruleId)).toEqual(["r-fast"]);
    expect(res.diagnostics[0]).toMatchObject({
      ruleId: "r-slow",
      kind: "timeout",
      retryClassification: "retryable",
      attempts: 2,
    });
  });

  it("respects AbortSignal cancellation", async () => {
    const controller = new AbortController();
    const rules: RecoverableRule[] = [
      {
        ruleId: "r-1",
        execute: () => {
          controller.abort();
          return [makeFinding("r-1")];
        },
      },
      { ruleId: "r-2", execute: () => [makeFinding("r-2")] },
    ];

    const res = await runRulesWithRecovery(rules, { signal: controller.signal });
    expect(res.incomplete).toBe(true);
    expect(res.findings.map((f) => f.ruleId)).toEqual(["r-1"]);
    expect(res.diagnostics[0].kind).toBe("cancelled");
  });

  it("classifies malformed input and infrastructure failures", async () => {
    const rules: RecoverableRule[] = [
      {
        ruleId: "r-malformed",
        execute: () => ("not-an-array" as unknown as Finding[]),
      },
      {
        ruleId: "r-infra",
        execute: () => {
          throw new Error("ECONNREFUSED upstream");
        },
      },
    ];

    const res = await runRulesWithRecovery(rules, {
      limits: { maxRetries: 1 },
    });

    expect(res.diagnostics).toHaveLength(2);
    expect(res.diagnostics[0]).toMatchObject({
      ruleId: "r-malformed",
      kind: "malformed_input",
      retryClassification: "non_retryable",
      attempts: 1,
    });
    expect(res.diagnostics[1]).toMatchObject({
      ruleId: "r-infra",
      kind: "infrastructure",
      retryClassification: "retryable",
      attempts: 2,
    });
  });

  it("enforces maxFindingsPerRule and maxTotalFindings bounds", async () => {
    const rules: RecoverableRule[] = [
      {
        ruleId: "r-many",
        execute: () => [
          makeFinding("r-many", 1),
          makeFinding("r-many", 2),
          makeFinding("r-many", 3),
        ],
      },
      {
        ruleId: "r-extra",
        execute: () => [makeFinding("r-extra", 4), makeFinding("r-extra", 5)],
      },
    ];

    const res = await runRulesWithRecovery(rules, {
      limits: { maxFindingsPerRule: 2, maxTotalFindings: 3 },
    });

    expect(res.findings).toHaveLength(3);
  });

  it("deduplicates findings across retries", () => {
    const f1 = makeFinding("r-1", 10);
    const f2 = makeFinding("r-1", 10);
    expect(deduplicateFindings([f1, f2])).toHaveLength(1);
  });

  it("sanitizes secrets and tokens from diagnostic messages", () => {
    const raw = "Failed with token=ghp_1234567890abcdef and Bearer my.secret.jwt";
    const sanitized = sanitizeDiagnosticMessage(raw);
    expect(sanitized).not.toContain("ghp_1234567890abcdef");
    expect(sanitized).not.toContain("my.secret.jwt");
    expect(sanitized).toContain("[REDACTED]");
  });

  it("classifies explicit failure kinds", () => {
    expect(classifyRuleFailure(new Error("x"), "timeout").retryClassification).toBe("retryable");
    expect(classifyRuleFailure(new Error("x"), "malformed_input").retryClassification).toBe("non_retryable");
  });
});
