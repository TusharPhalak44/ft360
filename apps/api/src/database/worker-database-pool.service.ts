import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import type { DatabasePoolHealth } from '@ft360/shared-types';
import { loadWorkerDatabaseConfig, type WorkerDatabaseConfig } from '../config/env.config';

interface WorkerRoleProbeRow {
  current_user: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  server_version: string;
}

@Injectable()
export class WorkerDatabasePoolService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerDatabasePoolService.name);
  private readonly config: WorkerDatabaseConfig;
  private readonly pool: Pool;
  private roleVerified = false;

  constructor() {
    this.config = loadWorkerDatabaseConfig();
    this.pool = new Pool({
      connectionString: this.config.workerUrl,
      min: 0,
      max: this.config.poolMax,
      idleTimeoutMillis: this.config.idleTimeoutMs,
      connectionTimeoutMillis: this.config.connectionTimeoutMs,
      statement_timeout: this.config.statementTimeoutMs,
      application_name: 'ft360-worker',
    });

    this.pool.on('error', (err) => {
      this.logger.error(`Unexpected idle worker PostgreSQL client error: ${err.message}`);
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.verifyWorkerRole();
    } catch (error) {
      if (error instanceof Error && error.message.includes('FATAL SECURITY VIOLATION')) {
        throw error;
      }
      if ((process.env.NODE_ENV?.trim() || 'development') === 'production') {
        throw error;
      }
      this.logger.warn(
        `Worker PostgreSQL pool not reachable yet (${error instanceof Error ? error.message : 'connection failed'}).`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async verifyWorkerRole(): Promise<WorkerRoleProbeRow> {
    const result = await this.pool.query<WorkerRoleProbeRow>(
      `SELECT
         current_user::text AS current_user,
         r.rolsuper,
         r.rolbypassrls,
         current_setting('server_version') AS server_version
       FROM pg_roles r
       WHERE r.rolname = current_user`,
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error('Unable to inspect worker PostgreSQL runtime role attributes.');
    }
    if (row.rolsuper) {
      throw new Error(
        `FATAL SECURITY VIOLATION: Worker DB role "${row.current_user}" has SUPERUSER enabled.`,
      );
    }
    if (row.rolbypassrls) {
      throw new Error(
        `FATAL SECURITY VIOLATION: Worker DB role "${row.current_user}" has BYPASSRLS enabled.`,
      );
    }
    if (row.current_user !== this.config.expectedRole) {
      throw new Error(
        `FATAL SECURITY VIOLATION: Worker pool connected as "${row.current_user}", expected "${this.config.expectedRole}".`,
      );
    }

    this.roleVerified = true;
    return row;
  }

  async connectClient(): Promise<PoolClient> {
    if (!this.roleVerified) {
      await this.verifyWorkerRole();
    }
    return this.pool.connect();
  }

  async queryWorker<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<R>> {
    if (!this.roleVerified) {
      await this.verifyWorkerRole();
    }
    return this.pool.query<R>(sql, [...params]);
  }

  async getHealth(): Promise<DatabasePoolHealth> {
    const start = performance.now();
    const roleInfo = await this.verifyWorkerRole();

    let appliedMigrations = 0;
    const regCheck = await this.pool.query<{ exists: string | null }>(
      `SELECT to_regclass('public.schema_migrations')::text AS exists`,
    );
    if (regCheck.rows[0]?.exists) {
      const countRes = await this.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM public.schema_migrations`,
      );
      appliedMigrations = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);
    }

    const latencyMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      connected: true,
      latencyMs,
      serverVersion: roleInfo.server_version,
      currentRole: roleInfo.current_user,
      bypassRls: roleInfo.rolbypassrls,
      isSuperuser: roleInfo.rolsuper,
      appliedMigrations,
      pool: {
        totalCount: this.pool.totalCount,
        idleCount: this.pool.idleCount,
        waitingCount: this.pool.waitingCount,
      },
    };
  }
}
