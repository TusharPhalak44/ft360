import { Injectable } from '@nestjs/common';
import type {
  DataAccessScope,
  PermissionEntity,
  PermissionScopePlane,
  RoleEntity,
  RolePermissionEntity,
  RoleUsageSummary,
  UserRoleAssignmentEntity,
} from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';

export interface CreateRoleInput {
  tenantId: string;
  slug: string;
  name: string;
  description?: string | null;
  isSystemRole?: boolean;
  dataAccessScope?: DataAccessScope;
}

export interface GrantPermissionInput {
  tenantId: string;
  roleId: string;
  permissionId: string;
}

export interface AssignRoleInput {
  tenantId: string;
  membershipId: string;
  roleId: string;
  assignedByMembershipId?: string | null;
}

interface RoleRow {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  description: string | null;
  is_system_role: boolean;
  data_access_scope: DataAccessScope;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RolePermissionRow {
  id: string;
  tenant_id: string;
  role_id: string;
  permission_id: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface AssignmentRow {
  id: string;
  tenant_id: string;
  membership_id: string;
  role_id: string;
  assigned_by_membership_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface EffectivePermissionRow {
  id: string;
  code: string;
  scope_plane: PermissionScopePlane;
  module_code: string;
  description: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

@Injectable()
export class RbacRepository {
  async createRole(tx: QueryExecutor, input: CreateRoleInput): Promise<RoleEntity> {
    const res = await tx.query<RoleRow>(
      `INSERT INTO public.roles (
         tenant_id,
         slug,
         name,
         description,
         is_system_role,
         data_access_scope
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING
         id, tenant_id, slug::text AS slug, name, description,
         is_system_role, data_access_scope, created_at, updated_at`,
      [
        input.tenantId,
        input.slug.trim().toLowerCase(),
        input.name.trim(),
        input.description ?? null,
        input.isSystemRole ?? false,
        input.dataAccessScope ?? 'OWN',
      ],
    );
    return this.mapRole(res.rows[0]);
  }

  async listRoles(tx: QueryExecutor, tenantId: string): Promise<RoleEntity[]> {
    const res = await tx.query<RoleRow>(
      `SELECT
         id, tenant_id, slug::text AS slug, name, description,
         is_system_role, data_access_scope, created_at, updated_at
       FROM public.roles
       WHERE tenant_id = $1
       ORDER BY slug ASC`,
      [tenantId],
    );
    return res.rows.map((r) => this.mapRole(r));
  }

  async findRoleById(
    tx: QueryExecutor,
    tenantId: string,
    roleId: string,
  ): Promise<RoleEntity | null> {
    const res = await tx.query<RoleRow>(
      `SELECT
         id, tenant_id, slug::text AS slug, name, description,
         is_system_role, data_access_scope, created_at, updated_at
       FROM public.roles
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, roleId],
    );
    return res.rows[0] ? this.mapRole(res.rows[0]) : null;
  }

  async listAssignablePermissions(tx: QueryExecutor): Promise<PermissionEntity[]> {
    const res = await tx.query<EffectivePermissionRow>(
      `SELECT id, code, scope_plane, module_code, description, created_at, updated_at
       FROM public.permissions
       WHERE scope_plane IN ('TENANT', 'PORTAL')
       ORDER BY module_code ASC, code ASC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      code: r.code,
      scopePlane: r.scope_plane,
      moduleCode: r.module_code,
      description: r.description,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
  }

  async getRoleUsageCounts(
    tx: QueryExecutor,
    tenantId: string,
    roleId: string,
  ): Promise<RoleUsageSummary> {
    const res = await tx.query<{
      assignment_count: string;
      pending_invitation_count: string;
      total_invitation_count: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM public.user_role_assignments WHERE tenant_id = $1 AND role_id = $2) AS assignment_count,
         (SELECT COUNT(*)::text FROM public.tenant_invitations WHERE tenant_id = $1 AND target_role_id = $2 AND status = 'PENDING') AS pending_invitation_count,
         (SELECT COUNT(*)::text FROM public.tenant_invitations WHERE tenant_id = $1 AND target_role_id = $2) AS total_invitation_count`,
      [tenantId, roleId],
    );
    const row = res.rows[0];
    return {
      roleId,
      assignmentCount: Number.parseInt(row?.assignment_count ?? '0', 10),
      pendingInvitationCount: Number.parseInt(row?.pending_invitation_count ?? '0', 10),
      totalInvitationCount: Number.parseInt(row?.total_invitation_count ?? '0', 10),
    };
  }

  async updateRole(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      roleId: string;
      name?: string;
      description?: string | null;
      dataAccessScope?: DataAccessScope;
    },
  ): Promise<RoleEntity | null> {
    const res = await tx.query<RoleRow>(
      `UPDATE public.roles
          SET name = COALESCE($3, name),
              description = CASE WHEN $4::boolean THEN $5 ELSE description END,
              data_access_scope = COALESCE($6, data_access_scope),
              updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2
        RETURNING
          id, tenant_id, slug::text AS slug, name, description,
          is_system_role, data_access_scope, created_at, updated_at`,
      [
        input.tenantId,
        input.roleId,
        input.name !== undefined ? input.name.trim() : null,
        input.description !== undefined,
        input.description ?? null,
        input.dataAccessScope ?? null,
      ],
    );
    return res.rows[0] ? this.mapRole(res.rows[0]) : null;
  }

  async listRolePermissions(
    tx: QueryExecutor,
    tenantId: string,
    roleId: string,
  ): Promise<PermissionEntity[]> {
    const res = await tx.query<EffectivePermissionRow>(
      `SELECT p.id, p.code, p.scope_plane, p.module_code, p.description, p.created_at, p.updated_at
       FROM public.role_permissions rp
       INNER JOIN public.permissions p ON p.id = rp.permission_id
       WHERE rp.tenant_id = $1 AND rp.role_id = $2
       ORDER BY p.module_code ASC, p.code ASC`,
      [tenantId, roleId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      code: r.code,
      scopePlane: r.scope_plane,
      moduleCode: r.module_code,
      description: r.description,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
  }

  async revokePermissionFromRole(
    tx: QueryExecutor,
    tenantId: string,
    roleId: string,
    permissionId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `DELETE FROM public.role_permissions
        WHERE tenant_id = $1 AND role_id = $2 AND permission_id = $3
        RETURNING id`,
      [tenantId, roleId, permissionId],
    );
    return res.rows.length > 0;
  }

  async deleteRole(tx: QueryExecutor, tenantId: string, roleId: string): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `DELETE FROM public.roles WHERE tenant_id = $1 AND id = $2 RETURNING id`,
      [tenantId, roleId],
    );
    return res.rows.length > 0;
  }

  async replaceMemberRolesViaRoutine(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      targetMembershipId: string;
      roleIds: string[];
      reason?: string | null;
      correlationId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<{ membershipId: string; assignedRoleIds: string[]; auditLogId: string }> {
    const res = await tx.query<{
      membership_id: string;
      assigned_role_ids: string[];
      audit_log_id: string | null;
    }>(
      `SELECT membership_id, assigned_role_ids, audit_log_id
       FROM public.fn_tenant_replace_member_roles(
         $1::uuid, $2::uuid, $3::uuid[], $4::varchar(500), $5::uuid, $6::inet, $7::varchar(512)
       )`,
      [
        input.tenantId,
        input.targetMembershipId,
        input.roleIds,
        input.reason ?? null,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    if (!row?.audit_log_id) {
      throw new Error('fn_tenant_replace_member_roles returned without audit_log_id');
    }
    return {
      membershipId: row.membership_id,
      assignedRoleIds: row.assigned_role_ids,
      auditLogId: row.audit_log_id,
    };
  }

  async grantPermissionToRole(
    tx: QueryExecutor,
    input: GrantPermissionInput,
  ): Promise<RolePermissionEntity> {
    const res = await tx.query<RolePermissionRow>(
      `INSERT INTO public.role_permissions (tenant_id, role_id, permission_id)
       VALUES ($1, $2, $3)
       RETURNING id, tenant_id, role_id, permission_id, created_at, updated_at`,
      [input.tenantId, input.roleId, input.permissionId],
    );
    const row = res.rows[0];
    return {
      id: row.id,
      tenantId: row.tenant_id,
      roleId: row.role_id,
      permissionId: row.permission_id,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async assignRoleToMembership(
    tx: QueryExecutor,
    input: AssignRoleInput,
  ): Promise<UserRoleAssignmentEntity> {
    const res = await tx.query<AssignmentRow>(
      `INSERT INTO public.user_role_assignments (
         tenant_id,
         membership_id,
         role_id,
         assigned_by_membership_id
       )
       VALUES ($1, $2, $3, $4)
       RETURNING id, tenant_id, membership_id, role_id, assigned_by_membership_id, created_at, updated_at`,
      [
        input.tenantId,
        input.membershipId,
        input.roleId,
        input.assignedByMembershipId ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      id: row.id,
      tenantId: row.tenant_id,
      membershipId: row.membership_id,
      roleId: row.role_id,
      assignedByMembershipId: row.assigned_by_membership_id,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async listEffectivePermissionsForMembership(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
  ): Promise<PermissionEntity[]> {
    const res = await tx.query<EffectivePermissionRow>(
      `SELECT DISTINCT
         p.id, p.code, p.scope_plane, p.module_code, p.description, p.created_at, p.updated_at
       FROM public.user_role_assignments ura
       INNER JOIN public.tenant_memberships tm
         ON tm.tenant_id = ura.tenant_id AND tm.id = ura.membership_id AND tm.status = 'ACTIVE'
       INNER JOIN public.roles r
         ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
       INNER JOIN public.role_permissions rp
         ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
       INNER JOIN public.permissions p
         ON p.id = rp.permission_id
       WHERE ura.tenant_id = $1
         AND ura.membership_id = $2
       ORDER BY p.code ASC`,
      [tenantId, membershipId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      code: r.code,
      scopePlane: r.scope_plane,
      moduleCode: r.module_code,
      description: r.description,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
  }

  private mapRole(row: RoleRow): RoleEntity {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      isSystemRole: row.is_system_role,
      dataAccessScope: row.data_access_scope,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }
}
