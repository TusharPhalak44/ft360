import { Injectable } from '@nestjs/common';
import type { QueryExecutor } from '../../database/database.types';

export interface PlatformOverviewMetricsRow {
  total_users: string;
  active_users: string;
  pending_users: string;
  active_tenants: string;
  active_sessions: string;
}

@Injectable()
export class PlatformBoundaryRepository {
  async getPlatformOverviewMetrics(tx: QueryExecutor): Promise<PlatformOverviewMetricsRow> {
    const res = await tx.query<PlatformOverviewMetricsRow>(
      `SELECT
         (SELECT COUNT(*)::text FROM public.users) AS total_users,
         (SELECT COUNT(*)::text FROM public.users WHERE status = 'ACTIVE') AS active_users,
         (SELECT COUNT(*)::text FROM public.users WHERE status = 'PENDING') AS pending_users,
         (SELECT COUNT(*)::text FROM public.tenants WHERE status IN ('ACTIVE', 'TRIAL')) AS active_tenants,
         (SELECT COUNT(*)::text FROM public.auth_sessions WHERE revoked_at IS NULL AND expires_at > NOW() AND idle_expires_at > NOW()) AS active_sessions`,
    );

    return res.rows[0];
  }
}
