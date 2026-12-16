// backs docs/RULE_PACK_ROLLBACK_RUNBOOK.md
import { RulePackRolloutService } from "./rule-pack-rollout.service";
import { InMemoryRulePackRolloutStore } from "./rule-pack-rollout-store";

const PACK = "soroban-core";

async function release(minSamples: number) {
  const service = new RulePackRolloutService({
    store: new InMemoryRulePackRolloutStore(),
    logger: { log: () => {} },
  });
  await service.registerPack(PACK, "1.4.2");
  await service.startRollout({
    packId: PACK,
    candidateVersion: "1.5.0",
    stages: [100],
    gate: { minSamples, maxFailureRatio: 0, autoRollback: true },
  });
  return service;
}

async function scan(service: RulePackRolloutService, scanId: string, outcome: "succeeded" | "failed") {
  const resolution = await service.resolveForScan({ tenantId: "tenant-a", scanId, packIds: [PACK] });
  await service.recordScanOutcome({ tenantId: "tenant-a", scanId, outcome });
  return resolution.selections[0].version;
}

describe("rolling back a faulty rule pack", () => {
  it("returns tenants to the old version when the gate is breached", async () => {
    const service = await release(2);

    await scan(service, "scan-1", "failed");
    await scan(service, "scan-2", "failed");

    expect((await service.getChannel(PACK))?.rollout?.state).toBe("rolled_back");
    expect(await scan(service, "scan-3", "succeeded")).toBe("1.4.2");
  });

  it("refuses to roll back a finished release, so it has to roll forward", async () => {
    const service = await release(1);
    await scan(service, "scan-1", "succeeded");
    await service.advance(PACK);

    await expect(service.rollback(PACK, "bad rule")).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

    await service.startRollout({ packId: PACK, candidateVersion: "1.5.1", stages: [100] });
    await service.advance(PACK, { force: true, reason: "restore 1.4.2 rules" });
    expect((await service.getChannel(PACK))?.stableVersion).toBe("1.5.1");
  });
});
