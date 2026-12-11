import { Injectable } from '@nestjs/common';
import type {
  OutboxEventRecord,
  OutboxEventStatus,
} from './event-interfaces';
import { mapOutboxRow, type OutboxRow } from './outbox.repository';
import { WorkerTransactionHelper } from './worker-transaction.helper';

@Injectable()
export class WorkerOutboxRepository {
  constructor(private readonly workerTx: WorkerTransactionHelper) {}

  async claimBatch(
    workerId: string,
    batchSize = 25,
    leaseSeconds = 60,
  ): Promise<OutboxEventRecord[]> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<OutboxRow>(
        `SELECT * FROM public.fn_platform_claim_outbox_events($1, $2, $3)`,
        [workerId, batchSize, leaseSeconds],
      ),
    );
    return result.rows.map(mapOutboxRow);
  }

  async markPublished(outboxId: string, workerId: string): Promise<boolean> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ published: boolean }>(
        `SELECT public.fn_platform_mark_outbox_published($1, $2) AS published`,
        [outboxId, workerId],
      ),
    );
    return result.rows[0]?.published === true;
  }

  async markFailed(
    outboxId: string,
    workerId: string,
    errorCode: string,
    errorMessage: string,
    backoffSeconds: number,
  ): Promise<OutboxEventStatus> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ status: OutboxEventStatus | null }>(
        `SELECT public.fn_platform_mark_outbox_failed($1, $2, $3, $4, $5) AS status`,
        [outboxId, workerId, errorCode, errorMessage, backoffSeconds],
      ),
    );
    return result.rows[0]?.status ?? 'PENDING';
  }

  async replayEvent(outboxId: string): Promise<boolean> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ replayed: boolean }>(
        `SELECT public.fn_platform_replay_outbox_event($1) AS replayed`,
        [outboxId],
      ),
    );
    return result.rows[0]?.replayed === true;
  }
}
