import { Injectable, Logger } from '@nestjs/common';
import { WorkerTransactionHelper } from './worker-transaction.helper';

export interface SubscriptionLifecycleSweepResult {
  readonly transitionedCount: number;
  readonly sweptAt: string;
}

@Injectable()
export class ScheduledSubscriptionLifecycleService {
  private readonly logger = new Logger(ScheduledSubscriptionLifecycleService.name);

  constructor(private readonly workerTx: WorkerTransactionHelper) {}

  /**
   * Executes `fn_worker_sweep_expired_subscriptions` strictly through the
   * authenticated `ft360_worker` connection pool (`WorkerTransactionHelper`).
   * Uses `FOR UPDATE SKIP LOCKED` in bounded batches for concurrency safety.
   */
  async sweepExpiredSubscriptions(batchSize = 200): Promise<SubscriptionLifecycleSweepResult> {
    const boundedBatch = Math.max(1, Math.min(batchSize, 500));

    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ transitioned_count: number }>(
        `SELECT public.fn_worker_sweep_expired_subscriptions($1) AS transitioned_count`,
        [boundedBatch],
      ),
    );

    const transitionedCount = result.rows[0]?.transitioned_count ?? 0;
    const sweptAt = new Date().toISOString();

    if (transitionedCount > 0) {
      this.logger.log(
        `Scheduled subscription lifecycle sweep transitioned ${transitionedCount} expired trial/grace subscription(s).`,
      );
    }

    return { transitionedCount, sweptAt };
  }
}
