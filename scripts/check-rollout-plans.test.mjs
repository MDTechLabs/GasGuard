import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkPlan } from "./check-rollout-plans.mjs";

const good = {
  packId: "soroban-core",
  candidateVersion: "1.5.0",
  stages: [1, 10, 100],
  gate: { minSamples: 50, maxFailureRatio: 0.02, autoRollback: true },
};

describe("rollout plan check (issue #1583)", () => {
  it("accepts a staged plan", () => {
    assert.deepEqual(checkPlan(good), []);
  });

  it("blocks shipping to everyone at once without a gate", () => {
    const errors = checkPlan({ ...good, stages: [100], gate: undefined });
    assert.ok(errors.includes("first stage must be 10 percent or less"));
    assert.ok(errors.includes("gate.autoRollback must be true"));
  });
});
