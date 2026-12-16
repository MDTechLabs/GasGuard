# Rule-pack rollback runbook

For a rule pack that crashes scans or floods false positives. Background: `RULE_PACK_STAGED_ROLLOUT.md`.

## Owner

Whoever started the rollout. If they are away, the on-call maintainer.

## While the rollout is live (active or paused)

1. `await rollouts.rollback(packId, "<reason>")`. Every tenant gets the baseline on its next new scan.
2. Check `getChannel(packId)`: state is `rolled_back` and `stableVersion` is the old version.

A breached gate does this on its own when `autoRollback` is on.

## After the rollout completed

A finished rollout cannot be rolled back. Roll forward:

1. Publish a higher patch version that carries the last good rules.
2. `startRollout` it, then `advance` with `force: true` and a reason.

## If the rollback itself fails

`CONFLICT` and `STORE_UNAVAILABLE` are retryable. If it still fails, set
`RULE_PACK_ROLLOUT_ENABLED=false` so live rollouts fall back to the stable version, then fix the store.

## Release blocking

Do not start another rollout of the pack until the cause has a regression fixture. The rollback test
(`rule-pack-rollback.spec.ts`) runs in the Rollout Release Gates workflow and blocks merge on failure.
