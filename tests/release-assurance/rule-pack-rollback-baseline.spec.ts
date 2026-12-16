/** After a rollback, scans must reproduce the persisted finding baseline. */

import { readFileSync } from "fs";
import * as path from "path";
import {
  computeFindingFingerprint,
  FingerprintableFinding,
} from "../../libs/engine/core/finding-fingerprint";
import { RulePackRolloutService } from "../../apps/api/src/rule-pack-rollout/rule-pack-rollout.service";
import { InMemoryRulePackRolloutStore } from "../../apps/api/src/rule-pack-rollout/rule-pack-rollout-store";

const fixture = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures", "rule-pack-baseline.json"), "utf8"),
) as {
  packId: string;
  baselineVersion: string;
  candidateVersion: string;
  source: string[];
  findings: Record<string, FingerprintableFinding[]>;
  baselineFingerprints: string[];
};

/** Stand-in analyzer: each pack version reports a fixed set of findings. */
const fingerprintsFor = (version: string) =>
  fixture.findings[version].map(
    (finding) => computeFindingFingerprint(finding, fixture.source.join("\n")).value,
  );

function drift(actual: string[]) {
  const baseline = fixture.baselineFingerprints;
  return {
    added: actual.filter((value) => !baseline.includes(value)),
    missing: baseline.filter((value) => !actual.includes(value)),
  };
}

describe("rule-pack rollback", () => {
  it("returns tenants to the persisted finding baseline", async () => {
    const service = new RulePackRolloutService({
      store: new InMemoryRulePackRolloutStore(),
      logger: { log: () => undefined },
    });
    await service.registerPack(fixture.packId, fixture.baselineVersion);
    await service.startRollout({
      packId: fixture.packId,
      candidateVersion: fixture.candidateVersion,
      stages: [100],
    });

    const during = await service.resolve("tenant-a", fixture.packId);
    expect(during?.version).toBe(fixture.candidateVersion);
    // Controlled regression: the candidate drifts, and the comparison says so.
    expect(drift(fingerprintsFor(during!.version)).added).toHaveLength(1);

    await service.rollback(fixture.packId, "candidate drifted from the baseline");

    const after = await service.resolve("tenant-a", fixture.packId);
    expect(after?.version).toBe(fixture.baselineVersion);
    expect(drift(fingerprintsFor(after!.version))).toEqual({ added: [], missing: [] });
  });
});
