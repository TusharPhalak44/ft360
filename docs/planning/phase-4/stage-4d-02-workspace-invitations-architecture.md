# Stage 4D-02 Architecture — Workspace Invitations & Mail Outbox Rendering

## 1. Business Purpose and Scope

Stage 4D-02 implements the end-to-end workspace invitation lifecycle and transactional email outbox rendering (`TENANT_INVITATION`) on top of the database security foundation (Stage 4D-00 / Migration `0010`), membership directory boundaries (Stage 4D-01), and decoupled platform infrastructure (`P1-02`).

In scope:
- Workspace-plane invitation management APIs (list, detail with outbox delivery status, issue, resend, revoke, expire stale).
- Recipient/public-plane invitation APIs (token preview, authenticated pending inbox, existing-user acceptance, atomic new-user registration + acceptance, authenticated decline).
- Transactional email outbox rendering and BullMQ dispatch for `TENANT_INVITATION`, including AES-256-GCM token sealing and development outbox preview support.
- Forward-only Migration `0011` (`fn_tenant_get_invitation_outbox_status`) to expose safe outbox delivery metadata without relaxing `FORCE RLS` on `public.auth_email_outbox`.

Out of scope:
- Subscription/entitlement enforcement, HRMS/CRM modules, role-management redesign, microservices, or frontend UI implementation.

---

## 2. Workspace Invitation Lifecycle

Invitations transition through states governed by `public.tenant_invitations` and Migration `0010` routines:
- **`PENDING`**: Created by `fn_tenant_issue_or_resend_invitation` with a SHA-256 token hash (`token_hash`), expiration timestamp, and `resend_count = 0`. Resending rotates `token_hash`, extends expiration, increments `resend_count` (capped at `10`), and enforces a `60`-second cooldown (`RESEND_COOLDOWN_ACTIVE`).
- **`ACCEPTED`**: Transitioned atomically via `fn_invitation_accept_existing_user` (for an authenticated user whose verified email matches `invited_email`) or `fn_invitation_accept_new_user` (creates user, verified email state, membership, role assignment, session family/session, and audit records in one transaction).
- **`REVOKED`**: Transitioned via `fn_tenant_revoke_invitation`, which also wipes any unsent encrypted token from `public.auth_email_outbox`.
- **`DECLINED`**: Transitioned via `fn_invitation_decline` by an authenticated recipient user (`withAuthenticatedUserTransaction`).
- **`EXPIRED`**: Transitioned in batches via `fn_tenant_expire_stale_invitations` (default batch size `100`, max `500`), or rejected on preview/accept when expired.

---

## 3. Reused Database Routines (Migration 0010) and New Migration 0011

### Reused Migration `0010` Routines
All core invitation state transitions and security invariants remain in Migration `0010` (migrations `0001`–`0010` are unmodified):
- `public.fn_tenant_issue_or_resend_invitation`
- `public.fn_tenant_enqueue_invitation_email_outbox`
- `public.fn_tenant_revoke_invitation`
- `public.fn_tenant_expire_stale_invitations`
- `public.fn_invitation_preview_by_token`
- `public.fn_invitation_list_for_authenticated_user`
- `public.fn_invitation_accept_existing_user`
- `public.fn_invitation_accept_new_user`
- `public.fn_invitation_decline`

### New Migration `0011` (`0011_tenant_invitation_outbox_status_view`)
`public.auth_email_outbox` enforces `FORCE ROW LEVEL SECURITY` where `ft360_app` `SELECT` access is restricted to `app_is_super_admin()`. To give workspace admins visibility into invitation email delivery status without weakening RLS or exposing `encrypted_action_token`, Migration `0011` adds:
- `public.fn_tenant_get_invitation_outbox_status(p_tenant_id UUID, p_invitation_id UUID)`
  - `STABLE`, `SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp`, owned by `ft360_migrator`.
  - `REVOKE ALL ON FUNCTION ... FROM PUBLIC`, `GRANT EXECUTE ON FUNCTION ... TO ft360_app`.
  - Enforces non-super-admin `app_current_tenant_id() = p_tenant_id`, active verified membership via `fn_verify_tenant_membership`, and `fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:invitations:read')`.
  - Returns only `outbox_id`, `status`, `attempt_count`, `max_attempts`, `last_error_code`, `last_error_redacted`, and `sent_at` for `kind = 'TENANT_INVITATION'`.

---

## 4. Backend Module Structure & API Boundaries

`TenantInvitationsModule` (`apps/api/src/modules/tenant-invitations/`) imports `FoundationDbModule` and registers:
- **Controllers:**
  - `WorkspaceInvitationsController` (`@Controller('workspace/invitations')`):
    - `GET /api/v1/workspace/invitations` — `TenantMembershipGuard`, `TenantPermissionGuard`, `@RequirePermissions('tenant:invitations:read')`
    - `GET /api/v1/workspace/invitations/:invitationId` — `TenantMembershipGuard`, `TenantPermissionGuard`, `@RequirePermissions('tenant:invitations:read')`
    - `POST /api/v1/workspace/invitations` — `TenantMembershipGuard`, `TenantAdminGuard`, `@RequirePermissions('tenant:invitations:manage')`
    - `POST /api/v1/workspace/invitations/expire-stale` — `TenantMembershipGuard`, `TenantAdminGuard`, `@RequirePermissions('tenant:invitations:manage')`
    - `POST /api/v1/workspace/invitations/:invitationId/resend` — `TenantMembershipGuard`, `TenantAdminGuard`, `@RequirePermissions('tenant:invitations:manage')`
    - `POST /api/v1/workspace/invitations/:invitationId/revoke` — `TenantMembershipGuard`, `TenantAdminGuard`, `@RequirePermissions('tenant:invitations:manage')`
  - `PublicInvitationsController` (`@Controller('invitations')`):
    - `@Public() GET /api/v1/invitations/preview?token=...`
    - `GET /api/v1/invitations/pending` (authenticated user session)
    - `POST /api/v1/invitations/accept` (authenticated user session)
    - `@Public() POST /api/v1/invitations/accept-register` (new user registration + acceptance)
    - `POST /api/v1/invitations/decline` (authenticated recipient user session; intentionally **not** `@Public()` to match `fn_invitation_decline`)
- **Service:** `TenantInvitationsService` (orchestration, token generation/hashing, cursor encoding/decoding, PG error mapping, session cookie/cache updates, outbox dispatch).
- **Repository:** `TenantInvitationsRepository` (parameterized SQL and calls to `fn_tenant_*` / `fn_invitation_*` routines).
- **DTOs:** `tenant-invitations.dto.ts` (`class-validator` + `class-transformer` normalization for email, UUIDs, pagination limits `1..100`, cursor length, password strength `12..128`, E.164 phone format).

---

## 5. Token Security, Mail Outbox & BullMQ Integration

1. **Token Generation & Storage:** `TokenService.generateOpaqueSecret()` generates a cryptographically random `rawToken` and its SHA-256 `tokenHashHex`. Only `tokenHashHex` is stored in `public.tenant_invitations`.
2. **Envelope Sealing:** `AuthMailOutboxService.sealInvitationToken(rawToken, normalizedEmail)` seals `rawToken` using AES-256-GCM (`v1:<iv>:<authTag>:<ciphertext>`) bound with AAD `<normalizedEmail>:TENANT_INVITATION`.
3. **Durable Persistence Before Queueing:** `fn_tenant_enqueue_invitation_email_outbox` persists the outbox record inside the same PostgreSQL transaction as `fn_tenant_issue_or_resend_invitation`.
4. **BullMQ Dispatch & Retries:** `AuthMailOutboxService.dispatchEnqueuedInvitation` pushes a secret-free `AuthMailJobPayload` (`{ outboxId, correlationId }`) to `AUTH_TRANSACTIONAL_MAIL_QUEUE` (`tenant_invitation`). If BullMQ enqueueing fails, the durable PostgreSQL outbox record is retained (`queuedToWorker: false`). `AuthTransactionalMailProcessor` claims outbox rows, opens the sealed token, renders `TENANT_INVITATION` HTML (with `escapeHtml`) and plain-text bodies pointing to `/invitations/accept?token=...`, delivers via `AuthMailProviderAdapter`, and schedules exponential backoff retries (`FAILED_RETRYABLE`) or dead-lettering (`TOKEN_EXPIRED_BEFORE_SEND` / non-retryable failures).
5. **Log Redaction & Dev Preview:** Delivery logs record only `correlationId`, `kind`, `outboxId`, `provider`, and `messageId` (errors pass through `redactMailLogText`). Dev outbox previews (`GET /api/v1/auth/dev-outbox?kind=TENANT_INVITATION`) are strictly gated to `auth.devOutboxEnabled` in `development`/`test` environments.

---

## 6. Tenant Isolation, RLS, Error Mapping & Audit Integrity

- Workspace operations execute inside `TenantTransactionManager.withVerifiedMemberTransaction(ctx, ...)` so `app.current_tenant_id`, `app.current_user_id`, and `app.is_platform_super_admin` are bound transaction-locally and RLS/FORCE RLS remain enforced.
- Recipient authenticated operations (`pending`, `accept`, `decline`) execute inside `TenantTransactionManager.withAuthenticatedUserTransaction(session.userId, ...)`.
- `acceptExistingUser` evicts the stale Redis session cache entry and re-signs the access token cookie with `activeTenantId` and `activeMembershipId`; `acceptNewUser` caches the new session in Redis and sets access/refresh/CSRF cookies.
- Mutating routines propagate `correlationId` (`ctx.correlationId` on workspace plane; validated `req.correlationId` or `randomUUID()` fallback on public/recipient plane) into PostgreSQL audit logs (`tenant_audit_logs` / `auth_audit_logs`).
- `TenantInvitationsService.rethrowMappedPgError` maps PostgreSQL SQLSTATE/constraint errors (`22007`/`22008`, `22023`, `23505`, `23514`, `42501`, `P0002`, `RESEND_COOLDOWN_ACTIVE`, `INVITATION_INVALID_OR_EXPIRED`, `CANNOT_INVITE_SELF`, `INVALID_ROLE_FOR_MEMBERSHIP_TYPE`) to structured NestJS HTTP exceptions.
