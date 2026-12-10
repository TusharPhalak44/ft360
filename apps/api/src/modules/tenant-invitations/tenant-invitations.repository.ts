import { Injectable } from '@nestjs/common';
import type {
  AcceptExistingInvitationResponsePayload,
  AuthenticatedPendingInvitationItem,
  InvitationOutboxDeliverySummary,
  InvitationPreviewPayload,
  InvitationStatus,
  MembershipType,
  TenantInvitationSummary,
} from '@ft360/shared-types';
import { DatabasePoolService } from '../../database/database-pool.service';
import type { QueryExecutor } from '../../database/database.types';

interface InvitationRow {
  id: string;
  tenant_id: string;
  invited_email: string;
  membership_type: MembershipType;
  target_role_id: string;
  job_title: string | null;
  status: InvitationStatus;
  expires_at: Date | string;
  resend_count: number;
  last_sent_at: Date | string;
  invited_by_user_id: string | null;
  invited_by_membership_id: string | null;
  accepted_at: Date | string | null;
  accepted_by_user_id: string | null;
  accepted_membership_id: string | null;
  revoked_at: Date | string | null;
  revoked_by_user_id: string | null;
  revoked_reason: string | null;
  declined_at: Date | string | null;
  declined_by_user_id: string | null;
  declined_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface IssuedInvitationRow {
  invitation_id: string;
  tenant_id: string;
  invited_email: string;
  membership_type: MembershipType;
  target_role_id: string;
  job_title: string | null;
  status: InvitationStatus;
  expires_at: Date | string;
  resend_count: number;
  last_sent_at: Date | string;
  invited_by_user_id: string | null;
  invited_by_membership_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  audit_log_id: string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function toNullableIso(val: Date | string | null): string | null {
  return val ? toIso(val) : null;
}

@Injectable()
export class TenantInvitationsRepository {
  constructor(private readonly dbPool: DatabasePoolService) {}

  async listTenantInvitations(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      status?: InvitationStatus | null;
      search?: string | null;
      cursorCreatedAt?: string | null;
      cursorId?: string | null;
      limit: number;
    },
  ): Promise<TenantInvitationSummary[]> {
    const escapedSearch = input.search
      ? `%${input.search.trim().toLowerCase().replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
      : null;

    const res = await tx.query<InvitationRow>(
      `SELECT
         id, tenant_id, invited_email::text AS invited_email, membership_type, target_role_id,
         job_title, status, expires_at, resend_count, last_sent_at,
         invited_by_user_id, invited_by_membership_id,
         accepted_at, accepted_by_user_id, accepted_membership_id,
         revoked_at, revoked_by_user_id, revoked_reason,
         declined_at, declined_by_user_id, declined_reason,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
         updated_at
       FROM public.tenant_invitations
       WHERE tenant_id = $1::uuid
         AND ($2::varchar(24) IS NULL OR status = $2::varchar(24))
         AND ($3::text IS NULL OR lower(invited_email::text) LIKE $3::text ESCAPE '\\')
         AND (
           $4::timestamptz IS NULL
           OR $5::uuid IS NULL
           OR (created_at, id) < ($4::timestamptz, $5::uuid)
         )
       ORDER BY created_at DESC, id DESC
       LIMIT $6::integer`,
      [
        input.tenantId,
        input.status ?? null,
        escapedSearch,
        input.cursorCreatedAt ?? null,
        input.cursorId ?? null,
        input.limit,
      ],
    );

    return res.rows.map((r) => this.mapInvitation(r));
  }

  async getTenantInvitationById(
    tx: QueryExecutor,
    tenantId: string,
    invitationId: string,
  ): Promise<{
    invitation: TenantInvitationSummary;
    outboxDelivery: InvitationOutboxDeliverySummary | null;
  } | null> {
    const res = await tx.query<InvitationRow>(
      `SELECT
         id, tenant_id, invited_email::text AS invited_email, membership_type, target_role_id,
         job_title, status, expires_at, resend_count, last_sent_at,
         invited_by_user_id, invited_by_membership_id,
         accepted_at, accepted_by_user_id, accepted_membership_id,
         revoked_at, revoked_by_user_id, revoked_reason,
         declined_at, declined_by_user_id, declined_reason,
         created_at, updated_at
       FROM public.tenant_invitations
       WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, invitationId],
    );
    const row = res.rows[0];
    if (!row) return null;

    const outboxRes = await tx.query<{
      outbox_id: string;
      status: string;
      attempt_count: number;
      max_attempts: number;
      last_error_code: string | null;
      last_error_redacted: string | null;
      sent_at: Date | string | null;
    }>(
      `SELECT
         outbox_id, status, attempt_count, max_attempts, last_error_code, last_error_redacted, sent_at
       FROM public.fn_tenant_get_invitation_outbox_status($1::uuid, $2::uuid)`,
      [tenantId, invitationId],
    );
    const o = outboxRes.rows[0];

    return {
      invitation: this.mapInvitation(row),
      outboxDelivery: o
        ? {
            outboxId: o.outbox_id,
            status: o.status,
            attemptCount: o.attempt_count,
            maxAttempts: o.max_attempts,
            lastErrorCode: o.last_error_code,
            lastErrorRedacted: o.last_error_redacted,
            sentAt: toNullableIso(o.sent_at),
          }
        : null,
    };
  }

  async issueOrResendInvitation(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      email: string;
      membershipType: MembershipType;
      targetRoleId: string;
      jobTitle: string | null;
      tokenHashHex: string;
      resendInvitationId?: string | null;
      resendCooldownSeconds?: number;
      correlationId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<{ invitation: TenantInvitationSummary; auditLogId: string }> {
    const res = await tx.query<IssuedInvitationRow>(
      `SELECT
         invitation_id, tenant_id, invited_email, membership_type, target_role_id,
         job_title, status, expires_at, resend_count, last_sent_at,
         invited_by_user_id, invited_by_membership_id, created_at, updated_at, audit_log_id
       FROM public.fn_tenant_issue_or_resend_invitation(
         $1::uuid, $2::citext, $3::varchar(24), $4::uuid, $5::varchar(120),
         $6::char(64), $7::uuid, $8::integer, $9::uuid, $10::inet, $11::varchar(512)
       )`,
      [
        input.tenantId,
        input.email,
        input.membershipType,
        input.targetRoleId,
        input.jobTitle,
        input.tokenHashHex,
        input.resendInvitationId ?? null,
        input.resendCooldownSeconds ?? 60,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      invitation: {
        id: row.invitation_id,
        tenantId: row.tenant_id,
        invitedEmail: row.invited_email,
        membershipType: row.membership_type,
        targetRoleId: row.target_role_id,
        jobTitle: row.job_title,
        status: row.status,
        expiresAt: toIso(row.expires_at),
        resendCount: row.resend_count,
        lastSentAt: toIso(row.last_sent_at),
        invitedByUserId: row.invited_by_user_id,
        invitedByMembershipId: row.invited_by_membership_id,
        acceptedAt: null,
        acceptedByUserId: null,
        acceptedMembershipId: null,
        revokedAt: null,
        revokedByUserId: null,
        revokedReason: null,
        declinedAt: null,
        declinedByUserId: null,
        declinedReason: null,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      },
      auditLogId: row.audit_log_id,
    };
  }

  async enqueueInvitationEmailOutbox(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      invitationId: string;
      recipientEmail: string;
      recipientDisplayName: string;
      encryptedActionToken: string;
      maxAttempts: number;
      correlationId: string;
    },
  ): Promise<string> {
    const res = await tx.query<{ outbox_id: string }>(
      `SELECT public.fn_tenant_enqueue_invitation_email_outbox(
         $1::uuid, $2::uuid, $3::citext, $4::varchar(160), $5::text, $6::integer, $7::uuid
       ) AS outbox_id`,
      [
        input.tenantId,
        input.invitationId,
        input.recipientEmail.trim().toLowerCase(),
        input.recipientDisplayName.trim().slice(0, 160),
        input.encryptedActionToken,
        input.maxAttempts,
        input.correlationId,
      ],
    );
    return res.rows[0].outbox_id;
  }

  async revokeInvitation(
    tx: QueryExecutor,
    input: {
      tenantId: string;
      invitationId: string;
      reason: string | null;
      correlationId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<{
    invitationId: string;
    status: InvitationStatus;
    revokedAt: string;
    auditLogId: string;
  }> {
    const res = await tx.query<{
      invitation_id: string;
      status: InvitationStatus;
      revoked_at: Date | string;
      audit_log_id: string;
    }>(
      `SELECT invitation_id, status, revoked_at, audit_log_id
       FROM public.fn_tenant_revoke_invitation(
         $1::uuid, $2::uuid, $3::varchar(500), $4::uuid, $5::inet, $6::varchar(512)
       )`,
      [
        input.tenantId,
        input.invitationId,
        input.reason,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      invitationId: row.invitation_id,
      status: row.status,
      revokedAt: toIso(row.revoked_at),
      auditLogId: row.audit_log_id,
    };
  }

  async expireStaleInvitations(
    tx: QueryExecutor,
    tenantId: string,
    batchSize: number,
  ): Promise<number> {
    const res = await tx.query<{ expired_count: number }>(
      `SELECT public.fn_tenant_expire_stale_invitations($1::uuid, $2::integer) AS expired_count`,
      [tenantId, batchSize],
    );
    return res.rows[0]?.expired_count ?? 0;
  }

  async previewInvitationByTokenHash(tokenHashHex: string): Promise<InvitationPreviewPayload> {
    const res = await this.dbPool.queryUnscoped<{
      valid: true;
      tenant_display_name: string;
      role_name: string;
      membership_type: MembershipType;
      invited_email_masked: string;
      expires_at: Date | string;
      existing_account_detected: boolean;
    }>(
      `SELECT
         valid, tenant_display_name, role_name, membership_type,
         invited_email_masked, expires_at, existing_account_detected
       FROM public.fn_invitation_preview_by_token($1::char(64))`,
      [tokenHashHex],
    );
    const row = res.rows[0];
    return {
      valid: true,
      tenantDisplayName: row.tenant_display_name,
      roleName: row.role_name,
      membershipType: row.membership_type,
      invitedEmailMasked: row.invited_email_masked,
      expiresAt: toIso(row.expires_at),
      existingAccountDetected: row.existing_account_detected,
    };
  }

  async listPendingInvitationsForUser(
    tx: QueryExecutor,
  ): Promise<AuthenticatedPendingInvitationItem[]> {
    const res = await tx.query<{
      invitation_id: string;
      tenant_id: string;
      tenant_slug: string;
      tenant_display_name: string;
      membership_type: MembershipType;
      role_name: string;
      invited_by_name: string | null;
      expires_at: Date | string;
      created_at: Date | string;
    }>(
      `SELECT
         invitation_id, tenant_id, tenant_slug, tenant_display_name,
         membership_type, role_name, invited_by_name, expires_at, created_at
       FROM public.fn_invitation_list_for_authenticated_user()`,
    );
    return res.rows.map((row) => ({
      invitationId: row.invitation_id,
      tenantId: row.tenant_id,
      tenantSlug: row.tenant_slug,
      tenantDisplayName: row.tenant_display_name,
      membershipType: row.membership_type,
      roleName: row.role_name,
      invitedByName: row.invited_by_name,
      expiresAt: toIso(row.expires_at),
      createdAt: toIso(row.created_at),
    }));
  }

  async acceptExistingUserInvitation(
    tx: QueryExecutor,
    input: {
      tokenHashHex: string;
      sessionId: string;
      correlationId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<AcceptExistingInvitationResponsePayload> {
    const res = await tx.query<{
      invitation_id: string;
      tenant_id: string;
      tenant_slug: string;
      tenant_display_name: string;
      membership_id: string;
      membership_type: MembershipType;
      target_role_id: string;
      session_id: string;
      tenant_audit_log_id: string;
      auth_audit_log_id: string;
    }>(
      `SELECT
         invitation_id, tenant_id, tenant_slug, tenant_display_name,
         membership_id, membership_type, target_role_id, session_id,
         tenant_audit_log_id, auth_audit_log_id
       FROM public.fn_invitation_accept_existing_user(
         $1::char(64), $2::uuid, $3::uuid, $4::inet, $5::varchar(512)
       )`,
      [
        input.tokenHashHex,
        input.sessionId,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      invitationId: row.invitation_id,
      tenantId: row.tenant_id,
      tenantSlug: row.tenant_slug,
      tenantDisplayName: row.tenant_display_name,
      membershipId: row.membership_id,
      membershipType: row.membership_type,
      targetRoleId: row.target_role_id,
      sessionId: row.session_id,
      tenantAuditLogId: row.tenant_audit_log_id,
      authAuditLogId: row.auth_audit_log_id,
    };
  }

  async acceptNewUserInvitation(input: {
    tokenHashHex: string;
    passwordHash: string;
    fullName: string;
    phoneE164?: string | null;
    refreshTokenHashHex: string;
    csrfSecretHashHex: string;
    idleTtlSeconds: number;
    absoluteTtlSeconds: number;
    correlationId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{
    userId: string;
    email: string;
    fullName: string;
    invitationId: string;
    tenantId: string;
    tenantSlug: string;
    tenantDisplayName: string;
    membershipId: string;
    membershipType: MembershipType;
    targetRoleId: string;
    sessionId: string;
    familyId: string;
    tenantAuditLogId: string;
    authAuditLogId: string;
  }> {
    const res = await this.dbPool.queryUnscoped<{
      user_id: string;
      email: string;
      full_name: string;
      invitation_id: string;
      tenant_id: string;
      tenant_slug: string;
      tenant_display_name: string;
      membership_id: string;
      membership_type: MembershipType;
      target_role_id: string;
      session_id: string;
      family_id: string;
      tenant_audit_log_id: string;
      auth_audit_log_id: string;
    }>(
      `SELECT
         user_id, email, full_name, invitation_id, tenant_id, tenant_slug,
         tenant_display_name, membership_id, membership_type, target_role_id,
         session_id, family_id, tenant_audit_log_id, auth_audit_log_id
       FROM public.fn_invitation_accept_new_user(
         $1::char(64), $2::text, $3::varchar(160), $4::varchar(24),
         $5::char(64), $6::char(64), $7::integer, $8::integer,
         $9::uuid, $10::inet, $11::varchar(512)
       )`,
      [
        input.tokenHashHex,
        input.passwordHash,
        input.fullName,
        input.phoneE164 ?? null,
        input.refreshTokenHashHex,
        input.csrfSecretHashHex,
        input.idleTtlSeconds,
        input.absoluteTtlSeconds,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      userId: row.user_id,
      email: row.email,
      fullName: row.full_name,
      invitationId: row.invitation_id,
      tenantId: row.tenant_id,
      tenantSlug: row.tenant_slug,
      tenantDisplayName: row.tenant_display_name,
      membershipId: row.membership_id,
      membershipType: row.membership_type,
      targetRoleId: row.target_role_id,
      sessionId: row.session_id,
      familyId: row.family_id,
      tenantAuditLogId: row.tenant_audit_log_id,
      authAuditLogId: row.auth_audit_log_id,
    };
  }

  async declineInvitation(
    tx: QueryExecutor,
    input: {
      tokenHashHex: string;
      reason?: string | null;
      correlationId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<{
    invitationId: string;
    tenantId: string;
    status: InvitationStatus;
    declinedAt: string;
    tenantAuditLogId: string;
    authAuditLogId: string;
  }> {
    const res = await tx.query<{
      invitation_id: string;
      tenant_id: string;
      status: InvitationStatus;
      declined_at: Date | string;
      tenant_audit_log_id: string;
      auth_audit_log_id: string;
    }>(
      `SELECT invitation_id, tenant_id, status, declined_at, tenant_audit_log_id, auth_audit_log_id
       FROM public.fn_invitation_decline(
         $1::char(64), $2::varchar(500), $3::uuid, $4::inet, $5::varchar(512)
       )`,
      [
        input.tokenHashHex,
        input.reason ?? null,
        input.correlationId,
        input.ipAddress ?? null,
        input.userAgent ?? null,
      ],
    );
    const row = res.rows[0];
    return {
      invitationId: row.invitation_id,
      tenantId: row.tenant_id,
      status: row.status,
      declinedAt: toIso(row.declined_at),
      tenantAuditLogId: row.tenant_audit_log_id,
      authAuditLogId: row.auth_audit_log_id,
    };
  }

  private mapInvitation(row: InvitationRow): TenantInvitationSummary {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      invitedEmail: row.invited_email,
      membershipType: row.membership_type,
      targetRoleId: row.target_role_id,
      jobTitle: row.job_title,
      status: row.status,
      expiresAt: toIso(row.expires_at),
      resendCount: row.resend_count,
      lastSentAt: toIso(row.last_sent_at),
      invitedByUserId: row.invited_by_user_id,
      invitedByMembershipId: row.invited_by_membership_id,
      acceptedAt: toNullableIso(row.accepted_at),
      acceptedByUserId: row.accepted_by_user_id,
      acceptedMembershipId: row.accepted_membership_id,
      revokedAt: toNullableIso(row.revoked_at),
      revokedByUserId: row.revoked_by_user_id,
      revokedReason: row.revoked_reason,
      declinedAt: toNullableIso(row.declined_at),
      declinedByUserId: row.declined_by_user_id,
      declinedReason: row.declined_reason,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }
}
