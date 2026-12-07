import { Injectable } from '@nestjs/common';
import type { AuthAuditLogEntry, PlatformAuthOverviewPayload } from '@ft360/shared-types';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { AuthRepository } from '../auth/auth.repository';
import { PlatformBoundaryRepository } from './platform-boundary.repository';

@Injectable()
export class PlatformBoundaryService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly platformRepo: PlatformBoundaryRepository,
    private readonly authRepo: AuthRepository,
  ) {}

  async getOverview(actorUserId: string): Promise<PlatformAuthOverviewPayload> {
    return this.txManager.withPlatformAdminTransaction(actorUserId, async (tx) => {
      const row = await this.platformRepo.getPlatformOverviewMetrics(tx);

      return {
        actorUserId,
        plane: 'PLATFORM_CONTROL_PLANE',
        metrics: {
          totalUsers: Number.parseInt(row.total_users, 10),
          activeUsers: Number.parseInt(row.active_users, 10),
          pendingUsers: Number.parseInt(row.pending_users, 10),
          activeTenants: Number.parseInt(row.active_tenants, 10),
          activeSessions: Number.parseInt(row.active_sessions, 10),
        },
      };
    });
  }

  async listPlatformAuthLogs(
    actorUserId: string,
    limitRaw?: string,
  ): Promise<AuthAuditLogEntry[]> {
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    const safeLimit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, parsedLimit)) : 50;

    return this.txManager.withPlatformAdminTransaction(actorUserId, (tx) =>
      this.authRepo.listAuditLogsInScope(tx, safeLimit),
    );
  }
}
