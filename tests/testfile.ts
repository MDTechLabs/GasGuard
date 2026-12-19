diff --git a/backend/src/config/env.config.ts b/backend/src/config/env.config.ts
index 8549749..ee3d8cf 100644
--- a/backend/src/config/env.config.ts
+++ b/backend/src/config/env.config.ts
@@ -456,6 +456,17 @@ const EnvSchema = z
       'Set to false to skip the process.exit() after a clean shutdown (e.g. under a test runner that owns the event loop)',
     ),
 
+    // Dispute juror pool escalation
+    DISPUTE_BACKUP_JUROR_POOL: z
+      .string()
+      .optional()
+      .describe(
+        'Comma-separated Stellar addresses of backup jurors. When a dispute misses quorum by its voting deadline, jurors from this pool are added to the dispute.',
+      ),
+    DISPUTE_MAX_POOL_ESCALATIONS: optionalNonnegativeInt().describe(
+      'Max times a dispute may widen its juror pool after a missed-quorum deadline. Default 1; 0 disables escalation.',
+    ),
+
     // Gig Expiry Worker Configuration
     GIG_EXPIRY_SWEEP_INTERVAL_MS: z.coerce
       .number()
diff --git a/backend/src/dispute/dispute-saga.quorum.spec.ts b/backend/src/dispute/dispute-saga.quorum.spec.ts
index 463394a..0e219ae 100644
--- a/backend/src/dispute/dispute-saga.quorum.spec.ts
+++ b/backend/src/dispute/dispute-saga.quorum.spec.ts
@@ -8,6 +8,7 @@ import { NotificationService } from '../notification/notification.service';
 import { REDIS_CLIENT } from '../common/redis/redis.module';
 import { MetricsService } from '../monitoring/metrics.service';
 import { ArweaveArchiveService } from './arweave-archive.service';
+import { resetEnvConfig, setTestEnv } from '../config/env.config';
 
 const JURORS = [
   'GJUROR1111111111111111111111111111111111111111111111111111',
@@ -142,4 +143,54 @@ describe('DisputeSagaService quorum, sweep and payout claim', () => {
     await expect(service.executePayout(sagaId, {})).rejects.toThrow(ConflictException);
     expect(escrowService.release).not.toHaveBeenCalled();
   });
+
+  describe('juror pool escalation on missed quorum', () => {
+    const BACKUP = [
+      'GBACKUP11111111111111111111111111111111111111111111111111',
+      'GBACKUP22222222222222222222222222222222222222222222222222',
+      'GBACKUP33333333333333333333333333333333333333333333333333',
+      'GBACKUP44444444444444444444444444444444444444444444444444',
+    ];
+    afterEach(() => {
+      delete process.env.DISPUTE_BACKUP_JUROR_POOL;
+      delete process.env.DISPUTE_MAX_POOL_ESCALATIONS;
+      resetEnvConfig();
+    });
+
+    it('adds backup jurors and extends the deadline when quorum is missed', async () => {
+      setTestEnv({ DISPUTE_BACKUP_JUROR_POOL: BACKUP.join(',') });
+      const { service } = await build(null);
+      const sagaId = await sagaInVoting(service);
+      await service.castVote(sagaId, { jurorAddress: JURORS[0]!, vote: 'depositor' });
+
+      const later = new Date(Date.now() + DISPUTE_VOTING_WINDOW_MS + 1000);
+      await service.sweepExpiredVoting(later);
+
+      const saga = await service.findById(sagaId);
+      expect(saga.assignedJurors!.length).toBe(9);
+      expect(saga.assignedJurors!.length % 2).toBe(1);
+      expect(saga.poolEscalationRound).toBe(1);
+      expect(saga.votes).toHaveLength(1);
+      expect(new Date(saga.votingDeadline!).getTime()).toBeGreaterThan(later.getTime());
+      expect(saga.currentStep).toBe(DisputeStep.VOTING);
+    });
+
+    it('does not escalate twice for the same missed deadline', async () => {
+      setTestEnv({ DISPUTE_BACKUP_JUROR_POOL: BACKUP.join(',') });
+      const { service } = await build(null);
+      const sagaId = await sagaInVoting(service);
+      const later = new Date(Date.now() + DISPUTE_VOTING_WINDOW_MS + 1000);
+      await service.sweepExpiredVoting(later);
+      await service.sweepExpiredVoting(later);
+      expect((await service.findById(sagaId)).poolEscalationRound).toBe(1);
+    });
+
+    it('flags manual review when no backup jurors are available', async () => {
+      setTestEnv({});
+      const { service } = await build(null);
+      const sagaId = await sagaInVoting(service);
+      await service.sweepExpiredVoting(new Date(Date.now() + DISPUTE_VOTING_WINDOW_MS + 1000));
+      expect((await service.findById(sagaId)).needsManualReview).toBe(true);
+    });
+  });
 });
diff --git a/backend/src/dispute/dispute-saga.service.ts b/backend/src/dispute/dispute-saga.service.ts
index 698e600..ccc3935 100644
--- a/backend/src/dispute/dispute-saga.service.ts
+++ b/backend/src/dispute/dispute-saga.service.ts
@@ -70,6 +70,10 @@ export const SAGA_EVENTS = {
   SAGA_COMPLETED: 'dispute.saga_completed',
   SAGA_COMPENSATING: 'dispute.saga_compensating',
   SAGA_FAILED: 'dispute.saga_failed',
+  /** Quorum missed at the deadline; backup jurors were added and voting extended. */
+  POOL_ESCALATED: 'dispute.pool_escalated',
+  /** Quorum missed and no backup jurors were available — needs a human. */
+  POOL_ESCALATION_FAILED: 'dispute.pool_escalation_failed',
 } as const;
 
 const SAGA_KEY_PREFIX = 'saga:';
@@ -80,6 +84,8 @@ const PAYOUT_CLAIM_PREFIX = 'saga:payout-claim:';
 /** How long jurors have to vote before the sweep may finalize on quorum (#852, #855). */
 export const DISPUTE_VOTING_WINDOW_MS = 72 * 60 * 60 * 1000;
 const VOTING_SWEEP_INTERVAL_MS = 60_000;
+/** Upper bound on the total juror count after a pool escalation (keeps the count odd). */
+const MAX_ESCALATED_POOL_SIZE = 15;
 const PAYOUT_CLAIM_TTL_MS = 5 * 60 * 1000;
 
 /** Emitted (see `GET /metrics`) every time a call falls back to the in-memory store. */
@@ -795,14 +801,25 @@ export class DisputeSagaService implements OnModuleInit, OnModuleDestroy {
 
   /**
    * Finalizes every VOTING saga whose voting window has closed and which has
-   * reached quorum (#855). Sagas below quorum are left for later.
+   * reached quorum (#855). Sagas below quorum get their juror pool widened
+   * (see `escalateJurorPool`) instead of stalling.
    */
   async sweepExpiredVoting(now: Date = getCurrentUtcDate()): Promise<number> {
     let finalized = 0;
     for (const saga of await this.findAll()) {
       if (saga.currentStep !== DisputeStep.VOTING || saga.verdict || !saga.votingDeadline) continue;
       if (new Date(saga.votingDeadline).getTime() > now.getTime()) continue;
-      if ((saga.votes?.length ?? 0) < this.quorumFor(saga)) continue;
+      if ((saga.votes?.length ?? 0) < this.quorumFor(saga)) {
+        // Deadline passed without quorum: widen the juror pool instead of stalling.
+        try {
+          await this.escalateJurorPool(saga.sagaId, now);
+        } catch (err) {
+          this.logger.warn(
+            `Saga ${saga.sagaId}: juror pool escalation failed — ${String(err)}`,
+          );
+        }
+        continue;
+      }
       try {
         await this.finalizeVoting(saga.sagaId);
         finalized++;
@@ -813,6 +830,91 @@ export class DisputeSagaService implements OnModuleInit, OnModuleDestroy {
     return finalized;
   }
 
+  /**
+   * Widens the juror pool of a VOTING saga that missed quorum by its deadline.
+   * Adds jurors from DISPUTE_BACKUP_JUROR_POOL (never the escrow parties or
+   * anyone already assigned), keeps the total odd, keeps existing votes, and
+   * opens a fresh voting window. Returns true if the pool was widened.
+   * Re-checks every condition under the saga mutex, so it is safe against
+   * concurrent votes and repeated sweeps.
+   */
+  async escalateJurorPool(sagaId: string, now: Date = getCurrentUtcDate()): Promise<boolean> {
+    return this.sagaMutex.lock(sagaId, async () => {
+      const saga = await this.findById(sagaId);
+      if (saga.currentStep !== DisputeStep.VOTING || saga.verdict || !saga.votingDeadline) {
+        return false;
+      }
+      if (new Date(saga.votingDeadline).getTime() > now.getTime()) return false;
+      if ((saga.votes?.length ?? 0) >= this.quorumFor(saga)) return false;
+      if (saga.needsManualReview) return false;
+
+      const round = saga.poolEscalationRound ?? 0;
+      const maxRounds = config.DISPUTE_MAX_POOL_ESCALATIONS ?? 1;
+      const assigned = saga.assignedJurors ?? [];
+      let added: string[] = [];
+
+      if (round < maxRounds) {
+        const escrow = await this.escrowService.findById(saga.escrowId);
+        const excluded = new Set<string>([
+          ...assigned,
+          ...(escrow ? [escrow.depositor, escrow.beneficiary] : []),
+        ]);
+        const candidates = [
+          ...new Set(
+            (config.DISPUTE_BACKUP_JUROR_POOL ?? '')
+              .split(',')
+              .map(a => a.trim())
+              .filter(Boolean),
+          ),
+        ].filter(a => !excluded.has(a));
+
+        const target = Math.min(assigned.length * 2 + 1, MAX_ESCALATED_POOL_SIZE);
+        added = candidates.slice(0, Math.max(0, target - assigned.length));
+        // Total juror count must stay odd to prevent ties.
+        if ((assigned.length + added.length) % 2 === 0) added.pop();
+      }
+
+      if (added.length === 0) {
+        saga.needsManualReview = true;
+        this.touch(saga);
+        await this.persistSaga(saga);
+        this.metrics.increment('dispute_pool_escalation_failed_total');
+        await this.webhookService.dispatch(SAGA_EVENTS.POOL_ESCALATION_FAILED, {
+          sagaId,
+          escrowId: saga.escrowId,
+          votesIn: saga.votes?.length ?? 0,
+          quorum: this.quorumFor(saga),
+        });
+        this.logger.error(
+          `Saga ${sagaId}: quorum missed and no backup jurors available — flagged for manual review`,
+        );
+        return false;
+      }
+
+      saga.assignedJurors = [...assigned, ...added];
+      saga.backupJurors = [...(saga.backupJurors ?? []), ...added];
+      saga.poolEscalationRound = round + 1;
+      saga.poolEscalatedAt = toUtcIsoString(now);
+      saga.votingDeadline = toUtcIsoString(new Date(now.getTime() + DISPUTE_VOTING_WINDOW_MS));
+      this.touch(saga);
+      await this.persistSaga(saga);
+
+      this.metrics.increment('dispute_pool_escalated_total');
+      await this.webhookService.dispatch(SAGA_EVENTS.POOL_ESCALATED, {
+        sagaId,
+        escrowId: saga.escrowId,
+        round: saga.poolEscalationRound,
+        addedJurors: added,
+        totalJurors: saga.assignedJurors.length,
+        votingDeadline: saga.votingDeadline,
+      });
+      this.logger.log(
+        `Saga ${sagaId}: quorum missed — added ${added.length} backup jurors (round ${saga.poolEscalationRound})`,
+      );
+      return true;
+    });
+  }
+
   /** Simple majority vote tally */
   private computeVerdict(votes: JurorVote[]): DisputeVerdict {
     const tally = { depositor: 0, beneficiary: 0, split: 0 };
diff --git a/backend/src/dispute/dispute.types.ts b/backend/src/dispute/dispute.types.ts
index fc70f18..8b9d50e 100644
--- a/backend/src/dispute/dispute.types.ts
+++ b/backend/src/dispute/dispute.types.ts
@@ -58,6 +58,14 @@ export interface DisputeSaga {
   votes?: JurorVote[];
   /** After this time the voting sweep finalizes the dispute once quorum is met. */
   votingDeadline?: string;
+  /** Number of times the juror pool was widened after a missed-quorum deadline. */
+  poolEscalationRound?: number;
+  /** When the pool was last widened (ISO). */
+  poolEscalatedAt?: string;
+  /** Backup jurors added by the pool escalation job, in the order added. */
+  backupJurors?: string[];
+  /** Set when quorum was missed and no further backup jurors could be added. */
+  needsManualReview?: boolean;
   verdict?: DisputeVerdict;
   payoutTxHash?: string;
   /** Evidence packages pinned during the dispute, in submission order. */
diff --git a/backend/src/webhook/webhook.controller.ts b/backend/src/webhook/webhook.controller.ts
index fcf354f..3d9be13 100644
--- a/backend/src/webhook/webhook.controller.ts
+++ b/backend/src/webhook/webhook.controller.ts
@@ -16,7 +16,7 @@ export class WebhookController {
       'Supported events:\n' +
       '- **Gig Events (Outbox)**: gig.created, gig.accepted, gig.expired, gig.cancelled\n' +
       '- **Dispute Events (Outbox)**: dispute.raised — sent once per dispute by the dispute saga, from every entry point, with the escrow payload plus sagaId\n' +
-      '- **Dispute Saga Events (Outbox)**: dispute.escalated, dispute.jurors_assigned, dispute.vote_cast, dispute.verdict_reached, dispute.payout_executed, dispute.saga_completed, dispute.saga_compensating, dispute.saga_failed\n' +
+      '- **Dispute Saga Events (Outbox)**: dispute.escalated, dispute.jurors_assigned, dispute.vote_cast, dispute.verdict_reached, dispute.payout_executed, dispute.saga_completed, dispute.saga_compensating, dispute.saga_failed, dispute.pool_escalated, dispute.pool_escalation_failed\n' +
       '- **IPFS Events (Outbox)**: ipfs.pin.created, ipfs.pin.degraded, ipfs.pin.restored, ipfs.pin.lost, ipfs.pin.failed, ipfs.pin.removed\n' +
       '- **Reconciliation Events (Outbox)**: escrow_reconciliation.drift_detected, escrow_reconciliation.escrow_backfilled\n\n' +
       'Pass events: ["*"] to subscribe to all events, or specify individual event types.',
