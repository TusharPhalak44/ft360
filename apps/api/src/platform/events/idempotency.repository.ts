import { Injectable } from '@nestjs/common';
import type { InboxAcquisitionResult, InboxConsumptionState } from './event-interfaces';
import { WorkerTransactionHelper } from './worker-transaction.helper';

@Injectable()
export class IdempotencyRepository {
  constructor(private readonly workerTx: WorkerTransactionHelper) {}

  async beginConsumption(
    tenantId: string,
    eventId: string,
    eventType: string,
    consumerName: string,
    correlationId: string,
    workerId: string,
    leaseSeconds = 60,
  ): Promise<InboxAcquisitionResult> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ acquisition_state: InboxConsumptionState; lease_token: string | null }>(
        `SELECT acquisition_state, lease_token
           FROM public.fn_platform_begin_event_consumption($1, $2, $3, $4, $5, $6, $7)`,
        [tenantId, eventId, eventType, consumerName, correlationId, workerId, leaseSeconds],
      ),
    );
    const row = result.rows[0];
    return {
      state: row?.acquisition_state ?? 'IN_PROGRESS',
      leaseToken: row?.lease_token ?? null,
    };
  }

  async completeConsumption(
    eventId: string,
    consumerName: string,
    workerId: string,
    leaseToken: string,
  ): Promise<boolean> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ completed: boolean }>(
        `SELECT public.fn_platform_complete_event_consumption($1, $2, $3, $4) AS completed`,
        [eventId, consumerName, workerId, leaseToken],
      ),
    );
    return result.rows[0]?.completed === true;
  }

  async failConsumption(
    eventId: string,
    consumerName: string,
    workerId: string,
    leaseToken: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<boolean> {
    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ failed: boolean }>(
        `SELECT public.fn_platform_fail_event_consumption($1, $2, $3, $4, $5, $6) AS failed`,
        [eventId, consumerName, workerId, leaseToken, errorCode, errorMessage],
      ),
    );
    return result.rows[0]?.failed === true;
  }
}

export { IdempotencyRepository as EventDeliveryRepository };
