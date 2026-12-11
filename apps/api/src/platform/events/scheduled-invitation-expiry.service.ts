import { Injectable, Logger } from '@nestjs/common';
import { WorkerTransactionHelper } from './worker-transaction.helper';

export interface InvitationExpirySweepResult {
  readonly expiredCount: number;
  readonly sweptAt: string;
}

@Injectable()
export class ScheduledInvitationExpiryService {
  private readonly logger = new Logger(ScheduledInvitationExpiryService.name);

  constructor(private readonly workerTx: WorkerTransactionHelper) {}

  /**
   * Executes `fn_tenant_expire_stale_invitations` strictly through the
   * authenticated `ft360_worker` connection pool (`WorkerTransactionHelper`),
   * without setting `app.is_super_admin = 'true'`.
   */
  async expireStaleInvitations(
    batchSize = 200,
    tenantId: string | null = null,
  ): Promise<InvitationExpirySweepResult> {
    const boundedBatch = Math.max(1, Math.min(batchSize, 500));

    const result = await this.workerTx.withWorkerTransaction((tx) =>
      tx.query<{ expired_count: number }>(
        `SELECT public.fn_tenant_expire_stale_invitations($1, $2) AS expired_count`,
        [tenantId, boundedBatch],
      ),
    );

    const expiredCount = result.rows[0]?.expired_count ?? 0;
    const sweptAt = new Date().toISOString();

    if (expiredCount > 0) {
      this.logger.log(
        `Scheduled invitation expiry sweep transitioned ${expiredCount} stale invitation(s) to EXPIRED.`,
      );
    }

    return { expiredCount, sweptAt };
  }
}
