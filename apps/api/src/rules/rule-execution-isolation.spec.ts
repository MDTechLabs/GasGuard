import {
  RuleExecutionIsolator,
  RuleExecutionLogEvent,
} from "./rule-execution-isolation";

describe("RuleExecutionIsolator", () => {
  it("classifies synchronous success and soft timeout deterministically", () => {
    let now = 1000;
    const isolator = new RuleExecutionIsolator(
      { budgetMs: 50, maxFindings: 10 },
      () => now,
    );

    const ok = isolator.run("g001", () => {
      now += 10;
      return [{ id: "f1" }];
    });
    expect(ok.status).toBe("ok");
    expect(ok.timeoutClassification).toBe("none");
    expect(ok.retryClassification).toBe("none");

    const soft = isolator.run("g002", () => {
      now += 100;
      return [{ id: "f2" }];
    });
    expect(soft.status).toBe("failed");
    if (soft.status === "failed") {
      expect(soft.reason).toBe("budget_exceeded");
      expect(soft.timeoutClassification).toBe("soft_timeout");
      expect(soft.retryClassification).toBe("non_retryable");
    }
  });

  it("classifies hard timeout as retryable and enforces retry budget", async () => {
    const logs: RuleExecutionLogEvent[] = [];
    const isolator = new RuleExecutionIsolator({
      budgetMs: 50,
      hardTimeoutMs: 15,
      maxRetries: 1,
      maxFindings: 10,
    });

    let calls = 0;
    const outcome = await isolator.runAsync(
      "g003",
      () =>
        new Promise((resolve) => {
          calls++;
          setTimeout(() => resolve([{ id: "late" }]), 100);
        }),
      {
        correlationId: "corr-rule-1",
        onLog: (e) => logs.push(e),
      },
    );

    expect(calls).toBe(2); // 1 initial + 1 retry
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.reason).toBe("hard_timeout");
      expect(outcome.timeoutClassification).toBe("hard_timeout");
      expect(outcome.retryClassification).toBe("retryable");
      expect(outcome.attempts).toBe(2);
      expect(outcome.correlationId).toBe("corr-rule-1");
    }
    expect(logs.length).toBe(2);
    expect(logs.every((l) => l.correlationId === "corr-rule-1")).toBe(true);
  });

  it("handles AbortSignal cancellation deterministically", async () => {
    const isolator = new RuleExecutionIsolator({ budgetMs: 100, maxRetries: 2 });
    const controller = new AbortController();
    controller.abort();

    const outcome = await isolator.runAsync("g004", () => [{ id: "never" }], {
      signal: controller.signal,
      correlationId: "corr-cancel",
    });

    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.reason).toBe("cancelled");
      expect(outcome.timeoutClassification).toBe("cancelled");
      expect(outcome.retryClassification).toBe("cancelled");
    }
  });

  it("rejects malformed inputs and classifies rule errors as non_retryable", async () => {
    expect(() => new RuleExecutionIsolator({ budgetMs: 0 })).toThrow(RangeError);
    expect(() => new RuleExecutionIsolator({ maxRetries: -1 })).toThrow(RangeError);

    const isolator = new RuleExecutionIsolator();
    expect(() => isolator.run("", () => [])).toThrow(TypeError);

    const errOutcome = await isolator.runAsync("g005", () => {
      throw new Error("malformed AST");
    });
    expect(errOutcome.status).toBe("failed");
    if (errOutcome.status === "failed") {
      expect(errOutcome.reason).toBe("error");
      expect(errOutcome.timeoutClassification).toBe("none");
      expect(errOutcome.retryClassification).toBe("non_retryable");
    }
  });
});
