import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  AuthAuditLogEntry,
  RoleEntity,
  VerifiedTenantContext,
  WorkspaceBoundaryContextPayload,
} from '@ft360/shared-types';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { AuthRepository } from '../auth/auth.repository';
import { RbacRepository } from '../foundation-db/rbac.repository';
import { WorkspaceBoundaryRepository } from './workspace-boundary.repository';

const ADMIN_ANY_CODES = new Set([
  'tenant:organization:manage',
  'tenant:settings:manage',
  'tenant:branding:manage',
  'tenant:members:manage',
  'tenant:roles:assign',
  'tenant:invitations:read',
  'tenant:invitations:manage',
  'tenant:admins:read',
  'tenant:admins:manage',
  'rbac:roles:manage',
  'audit:auth:read',
  'audit:tenant:read',
]);

export interface WorkspaceRbacPosturePayload {
  tenantId: string;
  roleCount: number;
  roles: RoleEntity[];
}

@Injectable()
export class WorkspaceBoundaryService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly workspaceRepo: WorkspaceBoundaryRepository,
    private readonly rbacRepo: RbacRepository,
    private readonly authRepo: AuthRepository,
  ) {}

  async getWorkspaceContext(
    ctx: VerifiedTenantContext,
  ): Promise<WorkspaceBoundaryContextPayload> {
    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx, verifiedMembershipId) => {
      const orgRow = await this.workspaceRepo.getWorkspaceOrganizationContext(
        tx,
        ctx.tenantId,
        verifiedMembershipId,
      );
      if (!orgRow) {
        throw new NotFoundException({
          code: 'WORKSPACE_CONTEXT_NOT_FOUND',
          message: 'Active workspace organization context not found.',
        });
      }

      const perms = await this.rbacRepo.listEffectivePermissionsForMembership(
        tx,
        ctx.tenantId,
        verifiedMembershipId,
      );
      const codes = perms.map((p) => p.code);

      return {
        tenantId: ctx.tenantId,
        membershipId: verifiedMembershipId,
        actorUserId: ctx.actorUserId,
        organization: {
          membershipId: verifiedMembershipId,
          tenantId: orgRow.tenant_id,
          tenantSlug: orgRow.tenant_slug,
          tenantDisplayName: orgRow.tenant_display_name,
          tenantStatus: orgRow.tenant_status,
          membershipType: orgRow.membership_type,
          membershipStatus: orgRow.membership_status,
        },
        effectivePermissions: codes,
        isTenantAdmin: codes.some((c) => ADMIN_ANY_CODES.has(c)),
      };
    });
  }

  async listTenantAuthLogs(
    ctx: VerifiedTenantContext,
    limitRaw?: string,
  ): Promise<AuthAuditLogEntry[]> {
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    const safeLimit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, parsedLimit)) : 50;

    return this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.authRepo.listAuditLogsInScope(tx, safeLimit),
    );
  }

  async getRbacPosture(ctx: VerifiedTenantContext): Promise<WorkspaceRbacPosturePayload> {
    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const roles = await this.rbacRepo.listRoles(tx, ctx.tenantId);
      return {
        tenantId: ctx.tenantId,
        roleCount: roles.length,
        roles,
      };
    });
  }
}
