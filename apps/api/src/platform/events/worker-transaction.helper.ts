import { Injectable, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { QueryExecutor } from '../../database/database.types';
import { WorkerDatabasePoolService } from '../../database/worker-database-pool.service';

@Injectable()
export class WorkerTransactionHelper {
  constructor(
    @Optional() private readonly workerDbPool?: WorkerDatabasePoolService,
  ) {}

  /**
   * Executes a platform background-worker database operation using the dedicated
   * `ft360_worker` connection pool (`WorkerDatabasePoolService`).
   * Rejects execution if invoked from an HTTP API context without the worker pool.
   */
  async withWorkerTransaction<T>(work: (tx: QueryExecutor) => Promise<T>): Promise<T> {
    if (!this.workerDbPool) {
      throw new Error(
        'WorkerDatabasePoolService is required for worker outbox/inbox operations and is not available in HTTP API context.',
      );
    }

    const client = await this.workerDbPool.connectClient();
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
           set_config('app.is_super_admin', 'false', true)`,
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
      'RESET app.current_tenant_id; RESET app.current_user_id; RESET app.is_super_admin;',
    );
  }
}
