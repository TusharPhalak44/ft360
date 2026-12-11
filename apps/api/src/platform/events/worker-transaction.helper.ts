import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabasePoolService } from '../../database/database-pool.service';
import type { QueryExecutor } from '../../database/database.types';

@Injectable()
export class WorkerTransactionHelper {
  constructor(private readonly dbPool: DatabasePoolService) {}

  /**
   * Executes a platform background-worker database operation inside a
   * transaction with `app.is_platform_worker = 'true'` (transaction-local).
   * Resets all session context variables before `BEGIN` and in `finally`.
   */
  async withWorkerTransaction<T>(work: (tx: QueryExecutor) => Promise<T>): Promise<T> {
    const client = await this.dbPool.connectClient();
    let inTransaction = false;
    let destroyClient = false;

    try {
      await this.sanitizeSessionVariables(client);
      await client.query('BEGIN');
      inTransaction = true;

      await client.query(
        `SELECT
           set_config('app.current_tenant_id', '', true),
           set_config('app.current_user_id', '', true),
           set_config('app.is_super_admin', 'false', true),
           set_config('app.is_platform_worker', 'true', true)`,
      );

      const executor: QueryExecutor = {
        query: (sql, params = []) => client.query(sql, [...params]),
      };
      const result = await work(executor);

      await client.query('COMMIT');
      inTransaction = false;
      return result;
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
          await this.sanitizeSessionVariables(client);
        } catch {
          destroyClient = true;
        }
      }
      client.release(destroyClient);
    }
  }

  private async sanitizeSessionVariables(client: PoolClient): Promise<void> {
    await client.query(
      'RESET app.current_tenant_id; RESET app.current_user_id; RESET app.is_super_admin; RESET app.is_platform_worker;',
    );
  }
}
