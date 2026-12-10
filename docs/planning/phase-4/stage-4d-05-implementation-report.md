# Stage 4D-05 Implementation Report — Member Status Lifecycle, Self-Leave & Ownership Transfer

## 1. Implementation Scope
Implemented Stage 4D-05 on branch `feature/phase-4d-05-member-lifecycle-ownership` from `origin/development` (`9ac9d3559e6a23ff0bb8da11fdd0c59ae7b34fba`), with **zero new SQL migrations** (`0001`–`0011` unchanged).

## 2. Files Created & Modified
- **Created:**
  - `apps/api/src/modules/tenant-memberships/workspace-ownership.controller.ts`
  - `apps/api/test/unit/phase4d-05-member-lifecycle-ownership.spec.ts`
  - `apps/api/test/integration/phase4d-05-member-lifecycle-ownership.int-spec.ts`
  - `docs/planning/phase-4/stage-4d-05-architecture.md`
  - `docs/planning/phase-4/stage-4d-05-implementation-plan.md`
  - `docs/planning/phase-4/stage-4d-05-risk-and-security-review.md`
  - `docs/planning/phase-4/stage-4d-05-implementation-report.md`
  - `docs/planning/phase-4/stage-4d-05-test-report.md`
- **Modified:**
  - `packages/shared-types/src/index.ts` — Added `TransitionMemberStatusRequest`, `TransitionMemberStatusResponsePayload`, `LeaveWorkspaceRequest`, `LeaveWorkspaceResponsePayload`, `WorkspaceAdminSummary`, `TransferOwnershipRequest`, `TransferOwnershipResponsePayload`.
  - `apps/api/src/modules/foundation-db/tenant-membership.repository.ts` — Added `getTenantSlugAndStatus`, `countActiveInternalAdmins`, `markMembershipSelfLeft`, `listWorkspaceAdmins`, `transferPrimaryOwner` (reusing `0008` `fn_tenant_transfer_primary_owner`, `0008` `fn_tenant_evict_member_sessions`, and `0010` `fn_tenant_transition_member_status`).
  - `apps/api/src/modules/tenant-memberships/tenant-memberships.dto.ts`, `tenant-memberships.service.ts`, `tenant-memberships.controller.ts`, `tenant-memberships.module.ts`.

## 3. APIs Introduced
- `POST /api/v1/workspace/members/:membershipId/status` (`TenantMembershipGuard`, `TenantAdminGuard`, `tenant:members:manage`) — `SUSPEND` / `REACTIVATE` / `REVOKE` with `10..500`-char reason, `PRIMARY_OWNER_TRANSFER_REQUIRED`, `CANNOT_MODIFY_OWN_MEMBERSHIP_STATUS`, session eviction, and `tenant_audit_logs`.
- `POST /api/v1/workspace/members/me/leave` (`TenantMembershipGuard`) — Voluntary self-leave (`REVOKED`), blocks primary owner (`422`) and last internal admin (`409`), unbinds tenant sessions, records `TENANT_MEMBER_LEFT` **before** flipping status to `REVOKED` (satisfying `tenant_audit_logs` `WITH CHECK` RLS atomically), and evicts Redis cache post-commit.
- `GET /api/v1/workspace/admins` (`TenantMembershipGuard`, `TenantPermissionGuard`, `tenant:admins:read`) — Active admin roster with `isPrimaryOwner` and `eligibleForOwnershipTransfer` flags (excluding suspended/revoked members).
- `POST /api/v1/workspace/ownership/transfer` (`TenantMembershipGuard`, `TenantAdminGuard`, `tenant:admins:manage`) — Validates `confirmationSlug` and delegates atomically to `fn_tenant_transfer_primary_owner` (`tenants FOR UPDATE`).

## 4. Session Invalidation & Failure Recovery
- PG unbinds `active_tenant_id = NULL, active_membership_id = NULL` via `fn_tenant_evict_member_sessions` inside the DB transaction.
- Post-commit, `RedisSessionCacheService.evictSessionCaches(evictedSessionIds)` deletes `sess:{sid}` without tombstoning global auth sessions, preserving unrelated Tenant B sessions.
- If Redis is unavailable, `evictSessionCaches` degrades safely (`[REDIS_UNAVAILABLE_FALLBACK_PG]`) while `JwtAuthGuard` + `TenantMembershipGuard` continue failing closed against live PostgreSQL `membership.status`.

## 5. Known Limitations
- Ownership transfer returns `notificationQueued: false` (no separate ownership-transfer email template was added in Stage 4D-05).
- Frontend UI screens for member lifecycle and ownership transfer are out of scope for this backend stage.
