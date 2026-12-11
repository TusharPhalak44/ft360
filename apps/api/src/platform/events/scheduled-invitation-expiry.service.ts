import { Injectable, Logger } from '@nestjs/common';
import { WorkerDatabasePoolService } from '../../database/worker-database-pool.service';

export interface InvitationExpirySweepResult {
  readonly expiredCount: number;
  readonly sweptAt: string;
}

@Injectable()
export class ScheduledInvitationExpiryService {
  private readonly logger = new Logger(ScheduledInvitationExpiryService.name);

  constructor(private readonly workerDbPool: WorkerDatabasePoolService) {}

  /**
   * Executes the existing PostgreSQL 0010 routine `fn_tenant_expire_stale_invitations`
   * inside an isolated platform-maintenance transaction with `app.is_super_admin = 'true'`
   * (transaction-local) and explicit session-variable sanitization on exit.
   */
  async expireStaleInvitations(
    batchSize = 200,
    tenantId: string | null = null,
  ): Promise<InvitationExpirySweepResult> {
    const boundedBatch = Math.max(1, Math.min(batchSize, 500));
    const client = await this.workerDbPool.connectClient();
    let inTransaction = false;
    let destroyClient = false;

    try {
      await client.query(
        `SELECT set_config('app.current_tenant_id', '', false),
                set_config('app.current_user_id', '', false),
                set_config('app.is_super_admin', 'false', false)`,
      );

      await client.query('BEGIN');
      inTransaction = true;

      await client.query(
        `SELECT set_config('app.is_super_admin', 'true', true)`,
      );

      const result = await client.query<{ expired_count: number }>(
        `SELECT public.fn_tenant_expire_stale_invitations($1, $2) AS expired_count`,
        [tenantId, boundedBatch],
      );

      await client.query('COMMIT');
      inTransaction = false;

      const expiredCount = result.rows[0]?.expired_count ?? 0;
      const sweptAt = new Date().toISOString();

      if (expiredCount > 0) {
        this.logger.log(
          `Scheduled invitation expiry sweep transitioned ${expiredCount} stale invitation(s) to EXPIRED.`,
        );
      }

      return { expiredCount, sweptAt };
    } catch (error) {
      if (inTransaction) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
      }
      throw error;
    } finally {
      if (!destroyClient) {
        try {
          await client.query(
            `SELECT set_config('app.current_tenant_id', '', false),
                    set_config('app.current_user_id', '', false),
                    set_config('app.is_super_admin', 'false', false)`,
          );
        } catch {
          destroyClient = true;
        }
      }
      client.release(destroyClient);
    }
  }
}
