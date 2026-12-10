# Stage 4D-05 Architecture — Member Status Lifecycle, Self-Leave & Ownership Transfer

**Status:** Read-Only Pre-Implementation Audit & Architecture Specification
**Verified Baseline:** `origin/development` @ `9ac9d3559e6a23ff0bb8da11fdd0c59ae7b34fba` (PR `#17`, Migrations `0001`–`0011`)
**Database Migration Impact:** **Zero new SQL migrations required** (reuses `0008` `fn_tenant_evict_member_sessions`, `0008` `fn_tenant_transfer_primary_owner`, and `0010` `fn_tenant_transition_member_status`).

---

## 1. Architecture Overview & Existing Implementation Audit

Verified against actual repository source (`origin/development`):
- **Schema (`0003`):** `public.tenant_memberships.status` enforces `chk_tenant_memberships_status`: `status IN ('INVITED', 'ACTIVE', 'SUSPENDED', 'REVOKED')`.
- **Database Routines:**
  - `0010` `public.fn_tenant_transition_member_status`: `SECURITY DEFINER`, enforces `tenant:members:manage` (and `tenant:admins:manage` for admin targets), blocks self-modification (`CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS`), blocks `SUSPEND`/`REVOKE` of `is_primary_owner = TRUE` (`PRIMARY_OWNER_TRANSFER_REQUIRED`), checks `users.status = 'ACTIVE'` on `REACTIVATE`, calls `fn_tenant_evict_member_sessions`, and writes `tenant_audit_logs`.
  - `0008` `public.fn_tenant_evict_member_sessions`: unbinds `active_tenant_id = NULL, active_membership_id = NULL` on `auth_sessions` for `(tenantId, membershipId)` and returns `evicted_session_ids`.
  - `0008` `public.fn_tenant_transfer_primary_owner`: locks `public.tenants FOR UPDATE`, verifies caller `is_primary_owner = TRUE`, verifies target is `ACTIVE` + `INTERNAL` + `tenant_admin`, atomically swaps `is_primary_owner`, and writes `TENANT_PRIMARY_OWNER_TRANSFERRED`.
- **Guards & Session Validation:**
  - `JwtAuthGuard` (`apps/api/src/common/jwt-auth.guard.ts`) calls `authRepo.validateSessionInDb` (`fn_auth_validate_session` in `0010`) on every non-public request, evicts non-operational tenant cache (`evictSessionCache`), and `TenantMembershipGuard` verifies `membership.status === 'ACTIVE'` directly in PostgreSQL (`403 TENANT_MEMBERSHIP_DENIED`). Thus, **a suspended or revoked member cannot use an existing access token** even before JWT expiry or during a Redis outage.

---

## 2. Membership States & Deactivation vs. Revocation

Evaluation of requested states against `0003`:
- **`ACTIVE`**: Full operational membership subject to RBAC permissions.
- **`SUSPENDED`** *(serves as reversible deactivation)*: Temporarily disables workspace access, evicts active tenant sessions, and preserves role/membership history for `REACTIVATE`. There is **no** separate `DEACTIVATED` enum value in `chk_tenant_memberships_status`; `SUSPENDED` fulfills reversible deactivation without altering `0003`.
- **`REVOKED`**: Permanent/hard membership termination (via admin `REVOKE` or member `self-leave`). Immediately evicts tenant sessions, retains historical audit/invitation attribution, and leaves `users` record intact. *(Note: `0010` `fn_tenant_transition_member_status` permits admin `REACTIVATE` from `REVOKED`, and `fn_invitation_accept_existing_user` restores `REVOKED` upon accepting a new `PENDING` invitation after clearing stale `user_role_assignments`.)*

### State-Transition Matrix

| Current State | Action | Target State | Allowed? | Actor & Required Permission | Reason Mandatory? | Reversible? |
|---|---|---|---|---|---|---|
| `INVITED` | `SUSPEND` / `REACTIVATE` / `REVOKE` | — | **No (`422`)** | — | — | — |
| `ACTIVE` | `SUSPEND` | `SUSPENDED` | **Yes** | Admin (`tenant:members:manage`; `tenant:admins:manage` if target is admin) | Yes (`10..500` chars) | Yes (`REACTIVATE`) |
| `ACTIVE` | `REVOKE` | `REVOKED` | **Yes** | Admin (`tenant:members:manage`; `tenant:admins:manage` if target is admin) | Yes (`10..500` chars) | Only via admin `REACTIVATE` or re-invite |
| `ACTIVE` | `LEAVE` (Self) | `REVOKED` | **Yes** *(non-owner)* | Self (`TenantMembershipGuard`; blocked if `is_primary_owner`) | Optional (`<=500` chars) | Re-invite required |
| `SUSPENDED` | `REACTIVATE` | `ACTIVE` | **Yes** | Admin (`tenant:members:manage`; requires `users.status = 'ACTIVE'`) | Yes (`10..500` chars) | Yes (`SUSPEND`/`REVOKE`) |
| `SUSPENDED` | `REVOKE` | `REVOKED` | **Yes** | Admin (`tenant:members:manage`) | Yes (`10..500` chars) | Only via admin `REACTIVATE` or re-invite |
| `REVOKED` | `SUSPEND` / `REVOKE` | — | **No (`422`)** | — | — | — |

---

## 3. Self-Leave & Ownership Transfer Design

### Self-Leave (`POST /api/v1/workspace/members/me/leave`)
1. Guarded by `TenantMembershipGuard` (verifies `ACTIVE` caller membership in operational tenant; no admin permission required).
2. Inside `withVerifiedMemberTransaction`:
   - Lock `public.tenants WHERE id = $1 FOR UPDATE` (serializes against concurrent ownership transfers / admin changes).
   - Lock caller's `tenant_memberships` row `FOR UPDATE`.
   - If `is_primary_owner === true`, reject with `422 PRIMARY_OWNER_TRANSFER_REQUIRED`.
   - If caller is the **last active internal tenant administrator** (e.g., edge case where primary owner check isn't sufficient), reject `409 LAST_TENANT_ADMIN_PROTECTED`.
   - Update `status = 'REVOKED'`, `revoked_at = NOW()`, `status_reason = reason ?? 'Voluntary workspace leave'`.
   - Call `fn_tenant_evict_member_sessions(ctx.tenantId, ctx.membershipId)` to unbind all active sessions for this tenant.
   - Record `TENANT_MEMBER_LEFT` in `tenant_audit_logs` with `correlationId`.
3. Post-commit: call `RedisSessionCacheService.evictSessionCache(sid)` for each evicted session ID (preserving unrelated Tenant B sessions).
4. Pending invitations issued by the leaving member remain intact (`invited_by_user_id` / `invited_by_membership_id` preserved).

### Ownership Transfer (`POST /api/v1/workspace/ownership/transfer`)
1. Guarded by `TenantMembershipGuard`, `TenantAdminGuard`, `@RequirePermissions('tenant:admins:manage')`.
2. Inside `withVerifiedMemberTransaction`:
   - Verify `dto.confirmationSlug` matches active `tenants.slug` (`400 CONFIRMATION_SLUG_MISMATCH`).
   - Delegate to `0008` `public.fn_tenant_transfer_primary_owner(tenantId, targetMembershipId, reason, correlationId, ip, ua)`:
     - Locks `tenants FOR UPDATE`, caller `FOR UPDATE`, target `FOR UPDATE`, current primary owner `FOR UPDATE`.
     - Verifies caller is `ACTIVE`, `INTERNAL`, `is_primary_owner = TRUE` (`403 PRIMARY_OWNER_REQUIRED`).
     - Verifies target is `ACTIVE`, `INTERNAL`, and holds `tenant_admin` (`422 TARGET_MUST_BE_ACTIVE_INTERNAL_MEMBER` / `TARGET_MUST_BE_ACTIVE_INTERNAL_ADMIN`).
     - Atomically clears `is_primary_owner` on previous owner and sets `is_primary_owner = TRUE` on target.
     - Writes `TENANT_PRIMARY_OWNER_TRANSFERRED` in `tenant_audit_logs`.
   - Previous owner retains their `tenant_admin` role until explicitly modified via `PUT /members/:id/roles`.

---

## 4. API Contracts & Authorization Model

### Administrative Membership Actions
| Method & Path | Permission | Request | Response (`200 OK`) | Errors |
|---|---|---|---|---|
| `POST /api/v1/workspace/members/:membershipId/status` | `tenant:members:manage` *(+`tenant:admins:manage` for admin targets)* | `{ action: 'SUSPEND' \| 'REACTIVATE' \| 'REVOKE', reason }` | `{ membershipId, previousStatus, currentStatus, evictedSessionCount, auditLogId }` | `400`, `403`, `404`, `422` |

### Member Self-Service Actions
| Method & Path | Permission | Request | Response (`200 OK`) | Errors |
|---|---|---|---|---|
| `POST /api/v1/workspace/members/me/leave` | Verified `ACTIVE` member (`TenantMembershipGuard`) | `{ reason? }` | `{ membershipId, tenantId, status: 'REVOKED', evictedSessionCount, auditLogId }` | `401`, `403`, `409`, `422` |

### Primary Ownership Actions
| Method & Path | Permission | Request | Response (`200 OK`) | Errors |
|---|---|---|---|---|
| `GET /api/v1/workspace/admins` | `tenant:admins:read` | — | `WorkspaceAdminSummary[]` | `401`, `403` |
| `POST /api/v1/workspace/ownership/transfer` | `tenant:admins:manage` + `is_primary_owner = TRUE` | `{ targetMembershipId, confirmationSlug, reason }` | `{ previousOwnerMembershipId, newOwnerMembershipId, tenantId, correlationId }` | `400`, `403`, `404`, `422` |

---

## 5. Audit, Notifications & Cross-Module Dependencies

- **Audit:** Every mutation writes to `public.tenant_audit_logs` with `ctx.correlationId` (`TENANT_MEMBER_SUSPENDED`, `TENANT_MEMBER_REACTIVATED`, `TENANT_MEMBER_REVOKED`, `TENANT_MEMBER_LEFT`, `TENANT_PRIMARY_OWNER_TRANSFERRED`).
- **Notifications:** Any future email notification for ownership transfer or suspension must run post-commit via `AuthMailOutboxService` / durable outbox so delivery failures never roll back committed ownership or membership state.
- **Cross-Module Boundaries:** `TenantMembershipsModule` depends only on `FoundationDbModule`, `TenantAuditModule`, and `AuthModule` (`RedisSessionCacheService`).
