# FunnelTrack360 — Stage 4D-00 Database & Security Foundation Implementation Report

**Branch:** `feature/phase-4d-00-database-security-foundation` (branched from `development` @ `e91bfd8e60270746d1c905f7a591568de76c6e2f`)
**Baseline Preservation:** Migrations `0001`–`0009` untouched (`22` public tables, `24` permissions catalog preserved)
**Architecture Constraints:** Zero-ORM strictly enforced (native PostgreSQL `pg` driver + SQL migrations + PostgreSQL 18 RLS/`FORCE RLS` + Redis)

---

## 1. Migration Summary

Stage 4D-00 adds forward/backward Migration `0010`:

- [0010_tenant_membership_invitation_security.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0010_tenant_membership_invitation_security.up.sql)
- [0010_tenant_membership_invitation_security.down.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0010_tenant_membership_invitation_security.down.sql)

### Objectives Resolved
1. **Member Directory & Lifecycle Isolation:** Exposes tenant-scoped workspace member directory, member detail, atomic status transitions (`SUSPEND`, `REACTIVATE`, `REVOKE`), and atomic role replacements via `SECURITY DEFINER` routines without weakening `users_select` or granting direct table mutation rights.
2. **Complete Invitation Lifecycle & Decline Model:** Adds `DECLINED` status support to `public.tenant_invitations` and implements full SQL routines for issuing/resending, revoking, unscoped previewing, authenticated recipient inbox listing, existing-user acceptance, new-user atomic registration+acceptance, declining, and batch stale expiry without exposing `token_hash` or granting direct write access to `ft360_app`.
3. **RBAC & Anti-Escalation Hardening:** Closes system-role metadata mutation, protects `tenant:admins:manage` custom roles identically to system `tenant_admin`, enforces grant-subset invariants on both `role_permissions` and `user_role_assignments`, blocks primary-owner direct deletes, and serializes concurrent admin removals with `FOR UPDATE` tenant locking.
4. **Role Referential Integrity (`ROLE_IN_USE`):** Switches `fk_ura_tenant_role` and `fk_ti_target_role` off destructive `ON DELETE CASCADE` onto `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`, backed by `BEFORE DELETE` protection while still permitting parent `public.tenants` cascade deletions cleanly.
5. **Multi-Tenant Session & Cache Safety:** Extends `fn_auth_validate_session` from 12 to 14 columns (`active_tenant_status`, `active_membership_status`), updates `AuthRepository` and `JwtAuthGuard` to validate operational tenant/membership states cleanly against PostgreSQL, and adds non-tombstoning single-tenant Redis session cache eviction (`RedisSessionCacheService.evictSessionCaches`).

---

## 2. Schema, Tables, Columns & Constraints Added or Modified

No new tables are introduced in Migration `0010` (`22` public tables invariant retained). Existing tables updated:

### 2.1 `public.tenant_invitations`
- **Columns Added:**
  - `declined_at TIMESTAMPTZ NULL`
  - `declined_by_user_id UUID NULL`
  - `declined_reason VARCHAR(500) NULL`
- **Constraints Added / Updated:**
  - `fk_ti_declined_by_user`: `FOREIGN KEY (declined_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL`
  - `chk_ti_status`: expanded to `status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED', 'DECLINED')`
  - `chk_ti_pending_recipient_unbound`: extended to require `declined_at IS NULL`, `declined_by_user_id IS NULL`, and `revoked_at IS NULL` (alongside `accepted_*`) while `'PENDING'`
  - `chk_ti_declined_integrity`: requires `declined_at IS NOT NULL`, `declined_by_user_id IS NOT NULL`, and `NULL` acceptance columns when `'DECLINED'`
  - `chk_ti_declined_initiator_distinct`: prevents `declined_by_user_id = invited_by_user_id`
  - `chk_ti_declined_reason_nonempty`: `declined_reason IS NULL OR btrim(declined_reason) <> ''`
  - `fk_ti_target_role`: replaced `ON DELETE CASCADE` with `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`
- **Index Added:**
  - `idx_ti_pending_expires ON public.tenant_invitations (expires_at ASC) WHERE status = 'PENDING'`

### 2.2 `public.user_role_assignments`
- **Constraint Updated:**
  - `fk_ura_tenant_role`: replaced `ON DELETE CASCADE` with `ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`

---

## 3. PostgreSQL Functions & Triggers Added or Modified

### 3.1 Internal Helpers
| Function | Security Mode | Owner | Notes |
|---|---|---|---|
| `public.fn_mask_email(p_email TEXT)` | `IMMUTABLE` (`SET search_path = pg_catalog, public, pg_temp`) | `ft360_migrator` | Masks local-part (`a***@domain.com` / `***`) for safe logs and unauthenticated invitation previews; `PUBLIC` execute revoked, granted to `ft360_app`. |
| `public.fn_role_is_protected_admin(p_tenant_id UUID, p_role_id UUID)` | `STABLE SECURITY DEFINER` | `ft360_migrator` | `TRUE` when role has `slug = 'tenant_admin'` OR holds `tenant:admins:manage` in `role_permissions`. Not granted to `ft360_app`. |
| `public.fn_actor_has_permission(p_tenant_id UUID, p_user_id UUID, p_permission_code VARCHAR)` | `STABLE SECURITY DEFINER` | `ft360_migrator` | Checks active membership permission possession cleanly inside server-side `SECURITY DEFINER` routines. Not granted to `ft360_app`. |

### 3.2 Workspace Directory & Membership Lifecycle Routines
| Function | Purpose | Key Guards / Behavior |
|---|---|---|
| `public.fn_tenant_list_workspace_members(...)` | Keyset-paginated workspace member directory | Requires `tenant:members:read`. Without `tenant:members:manage`, checks `tenant_settings.allow_member_directory_view` (42501 `MEMBER_DIRECTORY_RESTRICTED`), restricts results to `ACTIVE`, returns empty if non-`ACTIVE` filter passed, and nulls `employee_code`, `suspended_at`, `revoked_at`, `status_reason`. |
| `public.fn_tenant_get_workspace_member_detail(p_tenant_id UUID, p_membership_id UUID)` | Single member detail + roles + `effective_permissions` | Enforces `allow_member_directory_view` for non-managers; masks `phone_e164`, `employee_code`, `invited_by_user_id`, `suspended_at`, `revoked_at`, `status_reason`, and `effective_permissions` unless caller holds `tenant:members:manage`. |
| `public.fn_tenant_transition_member_status(...)` | Atomic `SUSPEND` / `REACTIVATE` / `REVOKE` | Requires `tenant:members:manage`; requires `tenant:admins:manage` when targeting protected admins; blocks self-targeting and primary-owner `SUSPEND`/`REVOKE`; enforces reason length `10..500`; validates global `users.status = 'ACTIVE'` on reactivation; clears `auth_sessions` tenant binding via `fn_tenant_evict_member_sessions`; writes immutable `tenant_audit_logs`. |
| `public.fn_tenant_replace_member_roles(...)` | Atomic replacement of member role assignments | Rejects `p_correlation_id IS NULL` pre-mutation (`22023 VALIDATION_ERROR: correlation_id is required`); requires `tenant:roles:assign` (or `tenant:admins:manage`), plus `tenant:admins:manage` when adding/removing any protected admin role; enforces grant-subset across caller's active permissions; protects primary owner from losing all admin roles; inserts new roles before deleting removed ones to avoid transient 0-admin window; unconditionally writes `TENANT_MEMBER_ROLES_UPDATED` and returns non-null `audit_log_id`. |

### 3.3 Invitation Lifecycle Routines
| Function | Purpose | Key Guards / Behavior |
|---|---|---|
| `public.fn_tenant_issue_or_resend_invitation(...)` | Create or resend `PENDING` invite | Rejects `p_correlation_id IS NULL` pre-mutation (`22023 VALIDATION_ERROR: correlation_id is required`); requires `tenant:invitations:manage` + `tenant:admins:manage` for admin target roles; blocks self-invite and external admin invites; enforces caller grant-subset; acquires email/tenant advisory lock; enforces cooldown (`p_resend_cooldown_seconds`) and max resend count (`10`); lazily expires overdue `PENDING` invites; marks prior outbox items `EXPIRED` (`SUPERSEDED_BY_NEWER_INVITATION_TOKEN`); unconditionally writes `TENANT_INVITATION_CREATED`/`RESENT` audit row and returns non-null `audit_log_id`. |
| `public.fn_tenant_revoke_invitation(...)` | Revoke `PENDING` invitation | Rejects `p_correlation_id IS NULL` pre-mutation (`22023 VALIDATION_ERROR: correlation_id is required`); requires `tenant:invitations:manage` (+ `tenant:admins:manage` for admin invite); updates status to `'REVOKED'`, expires queued outbox entries (`INVITATION_REVOKED`), unconditionally audits `TENANT_INVITATION_REVOKED` and returns non-null `audit_log_id`. |
| `public.fn_invitation_preview_by_token(p_token_hash CHAR)` | Unscoped invitation preview | Refuses tenant-scoped execution (`42501`). Validates active `'PENDING'` unexpired invite in operational tenant, returns non-identifying masked email and `existing_account_detected` boolean; uniformly raises `22023 INVITATION_INVALID_OR_EXPIRED` across missing/accepted/revoked/declined/expired states. |
| `public.fn_invitation_list_for_authenticated_user()` | Recipient pending invitations inbox | Unscoped verified non-super-admin `ACTIVE` user only; matches normalized email cleanly across `ACTIVE`/`TRIAL` tenants, excludes self-invitations, exposes zero `token_hash`. |
| `public.fn_invitation_accept_existing_user(...)` | Atomic accept & session switch | Enforces verified `ACTIVE` user matching `invited_email`, non-super-admin, non-self-invite, `FOR UPDATE` invite lock + operational tenant check; deletes any stale prior `user_role_assignments` on revoked/invited memberships before restoring `'ACTIVE'` status (preventing privilege resurrection or non-`INTERNAL` admin clashes); assigns `target_role_id`; marks invite `'ACCEPTED'`, clears outbox (`INVITATION_ACCEPTED`), binds session to target tenant/membership, emits dual `tenant_audit_logs` + `auth_audit_logs`. |
| `public.fn_invitation_accept_new_user(...)` | Atomic new user registration + accept + optional session | Serializes on `pg_advisory_xact_lock(hashtext('global_user_email:' || v_norm_email))` identically to `fn_auth_register_user`; aborts with `23505 USER_ALREADY_REGISTERED_SIGN_IN_TO_ACCEPT` without mutating the `PENDING` invite if account exists; otherwise creates verified `ACTIVE` user, `ACTIVE` membership, role assignment, optional session + refresh history, outbox expiry, and dual audits. |
| `public.fn_invitation_decline(...)` | Decline `PENDING` invitation | Requires authenticated verified matching recipient (`42501` if sender attempts decline); marks `'DECLINED'`, expires outbox (`INVITATION_DECLINED`), writes dual `tenant_audit_logs` + `auth_audit_logs`. |
| `public.fn_tenant_expire_stale_invitations(p_tenant_id UUID, p_batch_size INTEGER)` | Bounded `SKIP LOCKED` expiry sweeper | Batch limit `1..500`; tenant calls require `tenant:invitations:manage`; global `p_tenant_id IS NULL` sweep restricted to `session_user = 'ft360_migrator'` or `app_is_super_admin()`. Expires overdue `PENDING` invites and wipes outbox `encrypted_action_token`. |

### 3.4 Session Validation Routine Update
- `public.fn_auth_validate_session(p_session_id UUID, p_candidate_csrf_hash CHAR)`: Updated to 14 columns by `LEFT JOIN public.tenants` and `LEFT JOIN public.tenant_memberships`, appending `active_tenant_status` and `active_membership_status`.

### 3.5 Triggers Updated / Added
- `trg_roles_z_prevent_delete_in_use` (`trigger_prevent_role_delete_in_use`, `BEFORE DELETE ON public.roles`, `SECURITY DEFINER`): Alphabetically ordered after `trg_roles_protect_system_roles` so `42501 SYSTEM_ROLE_IMMUTABLE` always takes precedence on protected system roles; blocks direct custom-role deletion with `23503 ROLE_IN_USE` when referenced by `user_role_assignments` or `tenant_invitations`, while allowing parent `tenants` FK cascades (`pg_trigger_depth() > 1 AND NOT EXISTS (... tenants ...)`).
- `trg_roles_protect_system_roles` (`trigger_protect_system_roles`, `BEFORE INSERT OR UPDATE OR DELETE ON public.roles`, `SECURITY INVOKER`): Fixed `search_path = pg_catalog, public, pg_temp`, owned by `ft360_migrator`, `PUBLIC` execute revoked; blocks direct `ft360_app` updates (`slug`, `name`, `description`, `data_access_scope`, `is_system_role`) and deletes on system roles, plus post-bootstrap `is_system_role = TRUE` inserts once a tenant has role assignments.
- `trg_role_permissions_protect_system_and_custom` (`trigger_protect_role_permissions`, `BEFORE INSERT OR UPDATE OR DELETE ON public.role_permissions`, `SECURITY INVOKER`): Fixed `search_path = pg_catalog, public, pg_temp`, owned by `ft360_migrator`, `PUBLIC` execute revoked; unconditionally blocks `UPDATE`/`DELETE` and post-bootstrap `INSERT` on system role permissions; post-bootstrap custom roles require `rbac:roles:manage`, `tenant:admins:manage` to touch `tenant:admins:manage`, inline grant-subset enforcement, and `INTERNAL`-only assignee guard when granting `tenant:admins:manage`.
- `trg_ura_guard_role_assignment_escalation` (`trigger_guard_role_assignment_escalation`, `BEFORE INSERT OR UPDATE ON public.user_role_assignments`, `SECURITY INVOKER`): Fixed `search_path = pg_catalog, public, pg_temp`, owned by `ft360_migrator`, `PUBLIC` execute revoked; post-bootstrap direct assignments by `ft360_app` require `tenant:roles:assign` (plus `tenant:admins:manage` for protected admin roles) and caller grant-subset possession.
- `trigger_enforce_admin_membership_type()` (`SECURITY DEFINER`): Updated via `fn_role_is_protected_admin` so custom roles holding `tenant:admins:manage` also forbid non-`INTERNAL` membership holders or downgrades off `INTERNAL`.
- `trigger_prevent_last_tenant_admin_removal()` + `trg_role_permissions_prevent_last_admin_removal` (`AFTER UPDATE OR DELETE ON role_permissions`, `SECURITY DEFINER`): Serializes concurrent admin removals with `tenants ... FOR UPDATE` and counts effective active `INTERNAL` admins (`tenant_admin` slug OR custom roles holding `tenant:admins:manage`), including direct removal of `tenant:admins:manage` on custom roles.
- `trg_tenant_memberships_immutability` (`trigger_protect_membership_immutability`, `BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_memberships`, `SECURITY INVOKER`): Fixed `search_path = pg_catalog, public, pg_temp`, owned by `ft360_migrator`, `PUBLIC` execute revoked; blocks direct deletion (`pg_trigger_depth() <= 1`) of `is_primary_owner = TRUE` (`42501 PRIMARY_OWNER_TRANSFER_REQUIRED`) while permitting parent tenant cascade deletions.

---

## 4. RLS & Least-Privilege Grants

- **Ownership:** All tables, indexes, triggers, and `SECURITY DEFINER` routines remain owned by `ft360_migrator` (`NOSUPERUSER`, `NOBYPASSRLS`), never `ft360_app`.
- **`public.tenant_invitations` Isolation:** Column-level `GRANT SELECT` extended only to `(declined_at, declined_by_user_id, declined_reason)`. `token_hash` remains unreadable to `ft360_app` (`42501`), and direct `INSERT`/`UPDATE`/`DELETE` remain revoked.
- **`public.permissions` Catalog Behavior:** Remains RLS-protected when queried as `ft360_app`, requiring tenant context (`app.current_tenant_id()`) or super-admin context.
- **Function Execution Model:** `REVOKE ALL ... FROM PUBLIC` on all new/modified routines; `GRANT EXECUTE ... TO ft360_app` granted strictly to client/API-facing routines, keeping `fn_role_is_protected_admin` and `fn_actor_has_permission` private to `ft360_migrator`.

---

## 5. Role Privilege & Anti-Escalation Matrix

| Operation / Surface | System Roles (`is_system_role = TRUE`) | Custom Non-Admin Roles | Custom Admin Roles (`tenant:admins:manage`) |
|---|---|---|---|
| Edit metadata (`name`, `description`, `data_access_scope`, `slug`) | Denied for `ft360_app` (`42501`) | Allowed (`rbac:roles:manage` + API/guard checks) | Protected via admin governance |
| Mutate `role_permissions` directly | Always denied (`UPDATE`/`DELETE`), post-bootstrap `INSERT` denied (`42501`) | Requires `rbac:roles:manage` + caller must hold every granted permission | Additionally requires caller `tenant:admins:manage`; blocked if used by external member/invite; cannot remove last active `INTERNAL` admin |
| Assign role (`user_role_assignments` / routine) | Post-bootstrap requires `tenant:roles:assign` + grant-subset (`tenant:admins:manage` + `INTERNAL` for `tenant_admin`) | Requires `tenant:roles:assign` + caller holds all permissions on target role | Requires `tenant:admins:manage` + `INTERNAL` membership + grant-subset |
| Delete unused role | Denied for system roles (`42501`) | Allowed only when 0 `user_role_assignments` AND 0 `tenant_invitations` (`ROLE_IN_USE` `23503` otherwise) | Blocked if referenced; cannot drop last admin path |

---

## 6. Invitation Lifecycle & State Transitions

```
[PENDING] --(accept existing/new user, single-use FOR UPDATE lock)--> [ACCEPTED]
    |
    +--(matching verified recipient declines)-------------------------> [DECLINED]
    |
    +--(tenant admin revokes)-----------------------------------------> [REVOKED]
    |
    +--(resend within 10x limit after cooldown)--> [PENDING] (rotated token_hash, new expiry)
    |
    +--(lazy resend replacement or expiry sweep after expires_at)-----> [EXPIRED]
```

- Every terminal transition (`ACCEPTED`, `DECLINED`, `REVOKED`, `EXPIRED`) and token-rotating resend invalidates queued/retryable rows in `public.auth_email_outbox` by clearing `encrypted_action_token = NULL`, setting `status = 'EXPIRED'`, and recording non-PII `last_error_code` (`INVITATION_ACCEPTED`, `INVITATION_DECLINED`, `INVITATION_REVOKED`, `INVITATION_EXPIRED`, `SUPERSEDED_BY_NEWER_INVITATION_TOKEN`).
- `fn_invitation_accept_new_user` acquires `pg_advisory_xact_lock(hashtext('global_user_email:' || v_norm_email))` matching `fn_auth_register_user`; if an existing account races ahead, acceptance aborts cleanly with `23505 USER_ALREADY_REGISTERED_SIGN_IN_TO_ACCEPT` without consuming the `PENDING` invitation.

---

## 7. `SECURITY DEFINER` vs `SECURITY INVOKER` Inventory

- **15 `SECURITY DEFINER` Business/Auth Routines** (plus `trigger_prevent_role_delete_in_use`, `trigger_enforce_admin_membership_type`, `trigger_prevent_last_tenant_admin_removal`):
  - Owned by `ft360_migrator`, `SET search_path = pg_catalog, public, pg_temp`, `REVOKE ALL ... FROM PUBLIC`.
  - Where `ft360_migrator` session distinction is required inside `SECURITY DEFINER` (`fn_tenant_expire_stale_invitations`), `session_user <> 'ft360_migrator'` is checked rather than `current_user`.
- **`SECURITY INVOKER` DML Triggers** (`trigger_protect_system_roles`, `trigger_protect_role_permissions`, `trigger_guard_role_assignment_escalation`, `trigger_protect_membership_immutability`):
  - Intentionally `SECURITY INVOKER` (with `SET search_path = pg_catalog, public, pg_temp`) so `current_user` accurately distinguishes direct `ft360_app` DML attempts from privileged `ft360_migrator` or `SECURITY DEFINER` routine execution, performing inline RLS-respecting checks without exposing internal helper functions to `ft360_app`.

---

## 8. Audit Event Model

All Stage 4D-00 mutating `SECURITY DEFINER` routines enforce non-null `p_correlation_id` pre-mutation and emit atomic `tenant_audit_logs` (plus `auth_audit_logs` where applicable) within the same transaction, rolling back cleanly if audit insertion fails (leaving `fn_record_tenant_audit_log` direct `USER_ONBOARDING` blocking `42501` intact):

- **`tenant_audit_logs` (`TENANT` plane):**
  - `TENANT_MEMBER_SUSPENDED`, `TENANT_MEMBER_REACTIVATED`, `TENANT_MEMBER_REVOKED` (`resource_type = 'MEMBERSHIP'`, masked reason/counts, `evictedSessionCount`)
  - `TENANT_MEMBER_ROLES_UPDATED` (`resource_type = 'ROLE_ASSIGNMENT'`, `before_state.roleIds`, `after_state.roleIds`)
  - `TENANT_INVITATION_CREATED`, `TENANT_INVITATION_RESENT`, `TENANT_INVITATION_REVOKED` (`resource_type = 'INVITATION'`, `metadata.invitedEmailMasked`, zero raw token/hash)
- **Dual `USER_ONBOARDING` + `auth_audit_logs` Events:**
  - Existing-user accept: `TENANT_INVITATION_ACCEPTED` (`tenant_audit_logs`, `actor_plane = 'USER_ONBOARDING'`) + `TENANT_INVITATION_ACCEPTED` (`auth_audit_logs`)
  - New-user accept: `TENANT_INVITATION_ACCEPTED` (`tenant_audit_logs`, `actor_plane = 'USER_ONBOARDING'`, `registeredNewUser: true`) + `AUTH_USER_REGISTERED_VIA_INVITATION` (`auth_audit_logs`)
  - Recipient decline: `TENANT_INVITATION_DECLINED` (`tenant_audit_logs`, `actor_plane = 'USER_ONBOARDING'`) + `TENANT_INVITATION_DECLINED` (`auth_audit_logs`)

---

## 9. Session Lifecycle & Redis Cache Invalidation Behavior

1. **Authoritative PostgreSQL Validation:** [auth.repository.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/auth/auth.repository.ts#L352-L402) reads `active_tenant_status` and `active_membership_status` from `fn_auth_validate_session`.
2. **Guard & Cache Integrity:** In [jwt-auth.guard.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/common/jwt-auth.guard.ts#L126-L164), when PG reports an active session bound to a non-operational tenant (`status NOT IN ('ACTIVE', 'TRIAL')`) or non-`ACTIVE` membership:
   - Calls `sessionCache.evictSessionCache(dbSession.sessionId)` to clear stale cached tenant context.
   - Writes `activeTenantId: null` / `activeMembershipId: null` to Redis cache while keeping `dbSession.activeTenantId` / `dbSession.activeMembershipId` on `req.authSession` so `TenantMembershipGuard` cleanly emits `403 TENANT_SUSPENDED_OR_INACTIVE` / `403 TENANT_MEMBERSHIP_INACTIVE` rather than misleading `401`.
3. **Multi-Tenant Isolation:** [session-cache.service.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/auth/session-cache.service.ts#L124-L135) adds `evictSessionCaches(sessionIds)` to delete only `sess` keys (without setting `revoked_sess` tombstones), preserving global auth `/auth/me` and concurrent sessions bound to other organizations when a user is suspended or revoked in a single tenant.

---

## 10. Rollback Strategy

[0010_tenant_membership_invitation_security.down.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0010_tenant_membership_invitation_security.down.sql) cleanly reverts Schema + Routines + Triggers back to Migration `0009` posture:
1. Restores the 12-column Migration `0006` `fn_auth_validate_session(UUID, CHAR)` signature.
2. Drops all 12 Stage 4D-00 workspace/invitation `SECURITY DEFINER` routines and 3 internal helpers.
3. Restores prior `0004`/`0007`/`0008` trigger implementations (`trigger_protect_membership_immutability`, `trigger_prevent_last_tenant_admin_removal`, `trigger_enforce_admin_membership_type`, `trigger_protect_system_roles`) and drops `trg_role_permissions_*` and `trg_ura_guard_role_assignment_escalation`.
4. Restores `ON DELETE CASCADE` on `fk_ura_tenant_role` and `fk_ti_target_role`.
5. Preserves historical `'DECLINED'` rows before re-applying the `0008` `chk_ti_status` constraint by converting `status = 'DECLINED'` rows to `status = 'REVOKED'` with `revoked_reason = COALESCE(declined_reason, 'ROLLED_BACK_FROM_DECLINED')`, revokes new column grants, drops `idx_ti_pending_expires`, and drops the three `declined_*` columns.

- **Migration Checksum Integrity (`checksum_sha256`):** Verified against `public.schema_migrations.checksum_sha256` after rollback -> reapply -> status cycle using `SqlMigrationRunner` LF-normalized SHA-256 computation: all 10 migrations (`0001`–`0010`) matched byte-for-byte (`0010` = `d4839af6cb3a3251abb688b1b6a337f96841cfc9e2bdc26fcc5c4c731272a76a`).

---

## 11. API Integration Contract for Stages `4D-01` – `4D-06`

- **Shared Contracts ([index.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/packages/shared-types/src/index.ts#L614-L708)):** `InvitationStatus`, `MemberStatusTransitionAction`, `RoleSummaryRef`, `TenantMemberDirectoryItem`, `TenantMemberDetailPayload`, `TenantInvitationSummary`, `InvitationPreviewPayload`, `AuthenticatedPendingInvitationItem`, `RoleUsageSummary`.
- **Membership Repository ([tenant-membership.repository.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/foundation-db/tenant-membership.repository.ts#L178-L384)):** `listWorkspaceMembers`, `getWorkspaceMemberDetail`, `transitionMemberStatus`, `evictMemberSessionsInTenant`, plus updated `updateMembershipStatus` & `TenantMembershipEntity` mapping (`isPrimaryOwner`, `suspendedAt`, `revokedAt`, `statusReason`).
- **RBAC Repository ([rbac.repository.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/foundation-db/rbac.repository.ts#L121-L228)):** `findRoleById`, `listAssignablePermissions`, `getRoleUsageCounts`, `deleteRole`, `replaceMemberRolesViaRoutine` (requires non-null `correlationId: string` and returns non-null `auditLogId: string`).
- **Cache Eviction Hook ([session-cache.service.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/auth/session-cache.service.ts#L124-L135)):** Controllers/services in `4D-01` should pass `evictedSessionIds` from `transitionMemberStatus` directly into `sessionCache.evictSessionCaches(...)`.

---

## 12. Known Limitations & Deferred Work

- **Scope Boundary Respected:** NestJS REST controllers, DTO validation/services (`4D-01` – `4D-05`), `TENANT_INVITATION` mail-outbox template rendering & worker dispatch, and Next.js team/invitation UI routes remain intentionally deferred to subsequent Stage 4D milestones.
- **Stage `4D-06` Bulk Operations Tables:** Bulk member import/export tables/routines were intentionally not added in Migration `0010` so the existing 22-table / 24-permission Stage `4A` catalog invariant remains intact until dedicated `4D-06` migration delivery.
- **`P1-01` Audit Enforcement Remediated:** Updated `fn_tenant_replace_member_roles`, `fn_tenant_issue_or_resend_invitation`, and `fn_tenant_revoke_invitation` in [0010.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0010_tenant_membership_invitation_security.up.sql#L1408-L2145) plus `RbacRepository.replaceMemberRolesViaRoutine` ([rbac.repository.ts#L188-L228](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/foundation-db/rbac.repository.ts#L188-L228)) to require non-null `p_correlation_id` / `correlationId` pre-mutation (`22023`), make `tenant_audit_logs` inserts mandatory, and return non-null `auditLogId`.
- **CI Alignment:** `.github/workflows/ci.yml` (`postgres:18-alpine`, `redis:7-alpine`, `check:no-orm`, `lint`, `typecheck`, `db:migrate` -> `db:migrate:status` -> `db:migrate:rollback` -> `db:migrate`, `test:unit`, `test:integration`, `build`, `test:e2e`) already validates all Stage 4D-00 layers automatically without workflow changes. (`npm run test:e2e` was not executed locally in this Stage 4D-00 cycle.)
