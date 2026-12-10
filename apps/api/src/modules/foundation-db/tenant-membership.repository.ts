import { Injectable } from '@nestjs/common';
import type {
  ActiveUserTenantSummary,
  MembershipStatus,
  MembershipType,
  MemberStatusTransitionAction,
  RoleSummaryRef,
  TenantMemberDetailPayload,
  TenantMemberDirectoryItem,
  TenantMembershipEntity,
  TenantStatus,
} from '@ft360/shared-types';
import { isValidUuid } from '../../common/uuid.util';
import { DatabasePoolService } from '../../database/database-pool.service';
import type { QueryExecutor } from '../../database/database.types';

export interface CreateMembershipInput {
  tenantId: string;
  userId: string;
  membershipType?: MembershipType;
  status?: MembershipStatus;
  jobTitle?: string | null;
  employeeCode?: string | null;
  invitedByUserId?: string | null;
}

interface MembershipRow {
  id: string;
  tenant_id: string;
  user_id: string;
  membership_type: MembershipType;
  status: MembershipStatus;
  is_primary_owner: boolean;
  job_title: string | null;
  employee_code: string | null;
  invited_by_user_id: string | null;
  joined_at: Date | string | null;
  suspended_at: Date | string | null;
  revoked_at: Date | string | null;
  status_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface DirectoryMemberRow {
  membership_id: string;
  tenant_id: string;
  user_id: string;
  email: string;
  full_name: string;
  phone_e164?: string | null;
  membership_type: MembershipType;
  status: MembershipStatus;
  job_title: string | null;
  employee_code: string | null;
  is_primary_owner: boolean;
  invited_by_user_id?: string | null;
  joined_at: Date | string | null;
  suspended_at: Date | string | null;
  revoked_at: Date | string | null;
  status_reason: string | null;
  roles_json: RoleSummaryRef[] | null;
  effective_permissions?: string[] | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ActiveTenantRow {
  membership_id: string;
  tenant_id: string;
  tenant_slug: string;
  tenant_display_name: string;
  tenant_status: TenantStatus;
  membership_type: MembershipType;
  membership_status: MembershipStatus;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

@Injectable()
export class TenantMembershipRepository {
  constructor(private readonly dbPool: DatabasePoolService) {}

  async createMembership(
    tx: QueryExecutor,
    input: CreateMembershipInput,
  ): Promise<TenantMembershipEntity> {
    const status = input.status ?? 'INVITED';
    const joinedAt = status === 'ACTIVE' ? new Date().toISOString() : null;
    const res = await tx.query<MembershipRow>(
      `INSERT INTO public.tenant_memberships (
         tenant_id,
         user_id,
         membership_type,
         status,
         job_title,
         employee_code,
         invited_by_user_id,
         joined_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING
         id, tenant_id, user_id, membership_type, status, is_primary_owner,
         job_title, employee_code, invited_by_user_id, joined_at,
         suspended_at, revoked_at, status_reason, created_at, updated_at`,
      [
        input.tenantId,
        input.userId,
        input.membershipType ?? 'INTERNAL',
        status,
        input.jobTitle ?? null,
        input.employeeCode ?? null,
        input.invitedByUserId ?? null,
        joinedAt,
      ],
    );
    return this.mapMembership(res.rows[0]);
  }

  async findMembershipById(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
  ): Promise<TenantMembershipEntity | null> {
    const res = await tx.query<MembershipRow>(
      `SELECT
         id, tenant_id, user_id, membership_type, status, is_primary_owner,
         job_title, employee_code, invited_by_user_id, joined_at,
         suspended_at, revoked_at, status_reason, created_at, updated_at
       FROM public.tenant_memberships
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, membershipId],
    );
    return res.rows[0] ? this.mapMembership(res.rows[0]) : null;
  }

  async listMemberships(tx: QueryExecutor, tenantId: string): Promise<TenantMembershipEntity[]> {
    const res = await tx.query<MembershipRow>(
      `SELECT
         id, tenant_id, user_id, membership_type, status, is_primary_owner,
         job_title, employee_code, invited_by_user_id, joined_at,
         suspended_at, revoked_at, status_reason, created_at, updated_at
       FROM public.tenant_memberships
       WHERE tenant_id = $1
       ORDER BY created_at ASC`,
      [tenantId],
    );
    return res.rows.map((r) => this.mapMembership(r));
  }

  async updateMembershipStatus(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
    status: MembershipStatus,
    statusReason: string | null = null,
  ): Promise<TenantMembershipEntity | null> {
    const res = await tx.query<MembershipRow>(
      `UPDATE public.tenant_memberships
       SET
         status = $3::varchar(24),
         joined_at = CASE WHEN $3::varchar(24) = 'ACTIVE' AND joined_at IS NULL THEN NOW() ELSE joined_at END,
         suspended_at = CASE WHEN $3::varchar(24) = 'SUSPENDED' THEN NOW() ELSE NULL END,
         revoked_at = CASE WHEN $3::varchar(24) = 'REVOKED' THEN NOW() ELSE NULL END,
         status_reason = COALESCE($4::varchar(500), status_reason)
       WHERE tenant_id = $1 AND id = $2
       RETURNING
         id, tenant_id, user_id, membership_type, status, is_primary_owner,
         job_title, employee_code, invited_by_user_id, joined_at,
         suspended_at, revoked_at, status_reason, created_at, updated_at`,
      [tenantId, membershipId, status, statusReason],
    );
    return res.rows[0] ? this.mapMembership(res.rows[0]) : null;
  }

  async listWorkspaceMembers(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      status?: MembershipStatus | null;
      roleId?: string | null;
      membershipType?: MembershipType | null;
      search?: string | null;
      cursorCreatedAt?: string | null;
      cursorId?: string | null;
      limit?: number;
    },
  ): Promise<TenantMemberDirectoryItem[]> {
    const res = await tx.query<DirectoryMemberRow>(
      `SELECT
         membership_id, tenant_id, user_id, email, full_name, membership_type, status,
         job_title, employee_code, is_primary_owner, joined_at, suspended_at, revoked_at,
         status_reason, roles_json,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
         updated_at
       FROM public.fn_tenant_list_workspace_members(
         $1::uuid,
         $2::varchar(24),
         $3::uuid,
         $4::varchar(24),
         $5::text,
         $6::timestamptz,
         $7::uuid,
         $8::integer
       )`,
      [
        input.tenantId,
        input.status ?? null,
        input.roleId ?? null,
        input.membershipType ?? null,
        input.search ?? null,
        input.cursorCreatedAt ?? null,
        input.cursorId ?? null,
        input.limit ?? 25,
      ],
    );
    return res.rows.map((r) => ({
      membershipId: r.membership_id,
      tenantId: r.tenant_id,
      userId: r.user_id,
      email: r.email,
      fullName: r.full_name,
      membershipType: r.membership_type,
      status: r.status,
      jobTitle: r.job_title,
      employeeCode: r.employee_code,
      isPrimaryOwner: r.is_primary_owner,
      roles: Array.isArray(r.roles_json) ? r.roles_json : [],
      joinedAt: r.joined_at ? toIso(r.joined_at) : null,
      suspendedAt: r.suspended_at ? toIso(r.suspended_at) : null,
      revokedAt: r.revoked_at ? toIso(r.revoked_at) : null,
      statusReason: r.status_reason,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
  }

  async getWorkspaceMemberDetail(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
  ): Promise<TenantMemberDetailPayload | null> {
    const res = await tx.query<DirectoryMemberRow>(
      `SELECT
         membership_id, tenant_id, user_id, email, full_name, phone_e164, membership_type, status,
         job_title, employee_code, is_primary_owner, invited_by_user_id, joined_at,
         suspended_at, revoked_at, status_reason, roles_json, effective_permissions,
         created_at, updated_at
       FROM public.fn_tenant_get_workspace_member_detail($1::uuid, $2::uuid)`,
      [tenantId, membershipId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      membershipId: r.membership_id,
      tenantId: r.tenant_id,
      userId: r.user_id,
      email: r.email,
      fullName: r.full_name,
      phoneE164: r.phone_e164 ?? null,
      membershipType: r.membership_type,
      status: r.status,
      jobTitle: r.job_title,
      employeeCode: r.employee_code,
      isPrimaryOwner: r.is_primary_owner,
      invitedByUserId: r.invited_by_user_id ?? null,
      roles: Array.isArray(r.roles_json) ? r.roles_json : [],
      effectivePermissions: r.effective_permissions ?? [],
      joinedAt: r.joined_at ? toIso(r.joined_at) : null,
      suspendedAt: r.suspended_at ? toIso(r.suspended_at) : null,
      revokedAt: r.revoked_at ? toIso(r.revoked_at) : null,
      statusReason: r.status_reason,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  async transitionMemberStatus(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      targetMembershipId: string;
      action: MemberStatusTransitionAction;
      reason: string;
      correlationId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<{
    membershipId: string;
    previousStatus: MembershipStatus;
    currentStatus: MembershipStatus;
    evictedSessionIds: string[];
    auditLogId: string;
  }> {
    const res = await tx.query<{
      membership_id: string;
      previous_status: MembershipStatus;
      current_status: MembershipStatus;
      evicted_session_ids: string[] | null;
      audit_log_id: string;
    }>(
      `SELECT membership_id, previous_status, current_status, evicted_session_ids, audit_log_id
       FROM public.fn_tenant_transition_member_status(
         $1::uuid, $2::uuid, $3::varchar(24), $4::varchar(500), $5::uuid, $6::inet, $7::varchar(512)
       )`,
      [
        input.tenantId,
        input.targetMembershipId,
        input.action,
        input.reason,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      membershipId: row.membership_id,
      previousStatus: row.previous_status,
      currentStatus: row.current_status,
      evictedSessionIds: row.evicted_session_ids ?? [],
      auditLogId: row.audit_log_id,
    };
  }

  async lockMembershipForUpdate(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
  ): Promise<TenantMembershipEntity | null> {
    const res = await tx.query<MembershipRow>(
      `SELECT
         id, tenant_id, user_id, membership_type, status, is_primary_owner,
         job_title, employee_code, invited_by_user_id, joined_at,
         suspended_at, revoked_at, status_reason, created_at, updated_at
       FROM public.tenant_memberships
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [tenantId, membershipId],
    );
    return res.rows[0] ? this.mapMembership(res.rows[0]) : null;
  }

  async membershipHoldsProtectedAdminRole(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ holds_admin: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.user_role_assignments ura
         WHERE ura.tenant_id = $1
           AND ura.membership_id = $2
           AND public.fn_role_is_protected_admin($1, ura.role_id)
       ) AS holds_admin`,
      [tenantId, membershipId],
    );
    return Boolean(res.rows[0]?.holds_admin);
  }

  async updateMembershipMetadata(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      membershipId: string;
      jobTitle?: string | null;
      employeeCode?: string | null;
      membershipType?: MembershipType;
    },
  ): Promise<TenantMembershipEntity | null> {
    const res = await tx.query<MembershipRow>(
      `UPDATE public.tenant_memberships
          SET job_title = CASE WHEN $3::boolean THEN $4 ELSE job_title END,
              employee_code = CASE WHEN $5::boolean THEN $6 ELSE employee_code END,
              membership_type = COALESCE($7, membership_type),
              updated_at = NOW()
        WHERE tenant_id = $1 AND id = $2
        RETURNING
          id, tenant_id, user_id, membership_type, status, is_primary_owner,
          job_title, employee_code, invited_by_user_id, joined_at,
          suspended_at, revoked_at, status_reason, created_at, updated_at`,
      [
        input.tenantId,
        input.membershipId,
        input.jobTitle !== undefined,
        input.jobTitle ?? null,
        input.employeeCode !== undefined,
        input.employeeCode ?? null,
        input.membershipType ?? null,
      ],
    );
    return res.rows[0] ? this.mapMembership(res.rows[0]) : null;
  }

  async evictMemberSessionsInTenant(
    tx: QueryExecutor,
    tenantId: string,
    membershipId: string,
  ): Promise<string[]> {
    const res = await tx.query<{ evicted: string[] | null }>(
      `SELECT public.fn_tenant_evict_member_sessions($1::uuid, $2::uuid) AS evicted`,
      [tenantId, membershipId],
    );
    return res.rows[0]?.evicted ?? [];
  }

  async listUserActiveTenants(userId: string): Promise<ActiveUserTenantSummary[]> {
    if (!isValidUuid(userId)) {
      return [];
    }
    const res = await this.dbPool.queryUnscoped<ActiveTenantRow>(
      `SELECT
         membership_id,
         tenant_id,
         tenant_slug::text AS tenant_slug,
         tenant_display_name,
         tenant_status,
         membership_type,
         membership_status
       FROM public.fn_list_user_tenants($1::uuid)`,
      [userId.trim().toLowerCase()],
    );
    return res.rows.map((row) => ({
      membershipId: row.membership_id,
      tenantId: row.tenant_id,
      tenantSlug: row.tenant_slug,
      tenantDisplayName: row.tenant_display_name,
      tenantStatus: row.tenant_status,
      membershipType: row.membership_type,
      membershipStatus: row.membership_status,
    }));
  }

  private mapMembership(row: MembershipRow): TenantMembershipEntity {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      membershipType: row.membership_type,
      status: row.status,
      isPrimaryOwner: row.is_primary_owner,
      jobTitle: row.job_title,
      employeeCode: row.employee_code,
      invitedByUserId: row.invited_by_user_id,
      joinedAt: row.joined_at ? toIso(row.joined_at) : null,
      suspendedAt: row.suspended_at ? toIso(row.suspended_at) : null,
      revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
      statusReason: row.status_reason,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }
}
