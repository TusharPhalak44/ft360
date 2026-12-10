# Stage 4D-05 Implementation Plan

**Verified Baseline:** `origin/development` @ `9ac9d3559e6a23ff0bb8da11fdd0c59ae7b34fba`
**Database Migration Impact:** **Zero new SQL migrations required** (`0001`–`0011` remain unchanged).

---

## 1. Database Impact Assessment

| Requirement | Classification | Rationale |
|---|---|---|
| Member status (`INVITED`, `ACTIVE`, `SUSPENDED`, `REVOKED`), `suspended_at`, `revoked_at`, `status_reason` | **1. Existing sufficient** | Defined in `0003` `tenant_memberships` (`chk_tenant_memberships_status`); `SUSPENDED` covers reversible deactivation. |
| Suspend / Reactivate / Revoke routine + session eviction | **1. Existing sufficient** | `0010` `fn_tenant_transition_member_status` + `0008` `fn_tenant_evict_member_sessions` already exist and are wrapped in `TenantMembershipRepository.transitionMemberStatus`. |
| Primary ownership representation & atomic transfer | **1. Existing sufficient** | `0003` `is_primary_owner` + `0008` `fn_tenant_transfer_primary_owner` (`tenants FOR UPDATE` + `PRIMARY_OWNER_REQUIRED` + audit). |
| Voluntary self-leave (`members/me/leave`) | **1. Existing sufficient** | Implemented in `TenantMembershipsService` + `TenantMembershipRepository` inside `withVerifiedMemberTransaction` (`tenants FOR UPDATE` + `tenant_memberships` update + `0008` `fn_tenant_evict_member_sessions` + `TenantAuditService`). |
| Admin roster (`GET /workspace/admins`) | **1. Existing sufficient** | Read query in `TenantMembershipRepository` using `0010` `fn_role_is_protected_admin`. |

---

## 2. Files to Create / Modify

- **Modify `packages/shared-types/src/index.ts`:**
  - `TransitionMemberStatusRequest`, `TransitionMemberStatusResponsePayload`
  - `LeaveWorkspaceRequest`, `LeaveWorkspaceResponsePayload`
  - `WorkspaceAdminSummary`
  - `TransferOwnershipRequest`, `TransferOwnershipResponsePayload`
- **Modify `apps/api/src/modules/foundation-db/tenant-membership.repository.ts`:**
  - Reuse `transitionMemberStatus` and `evictMemberSessionsInTenant`.
  - Add `markMembershipSelfLeft`, `countActiveInternalAdmins`, `listWorkspaceAdmins`, `getTenantSlugById`, `transferPrimaryOwner`.
- **Modify `apps/api/src/modules/tenant-memberships/`:**
  - `tenant-memberships.dto.ts`: `TransitionMemberStatusDto`, `LeaveWorkspaceDto`, `TransferOwnershipDto`.
  - `tenant-memberships.service.ts`: `transitionMemberStatus`, `leaveWorkspace`, `listWorkspaceAdmins`, `transferOwnership`, plus post-commit `RedisSessionCacheService.evictSessionCache` loop.
  - `tenant-memberships.controller.ts` (`workspace/members`): add `POST :membershipId/status` and `POST me/leave` (note: place `me/leave` route cleanly, or in a dedicated `WorkspaceOwnershipController` for `admins` & `ownership/transfer`).
  - `workspace-ownership.controller.ts` (`@Controller('workspace')`): `GET admins`, `POST ownership/transfer`.
  - `tenant-memberships.module.ts`: register `WorkspaceOwnershipController`.
- **Create Tests:**
  - `apps/api/test/unit/phase4d-05-member-lifecycle-ownership.spec.ts`
  - `apps/api/test/integration/phase4d-05-member-lifecycle-ownership.int-spec.ts`

---

## 3. Implementation & Verification Sequence

1. Create branch `feature/phase-4d-05-member-lifecycle-ownership` from `origin/development` (`9ac9d3559e6a23ff0bb8da11fdd0c59ae7b34fba`).
2. Add shared types -> repository methods -> DTOs -> service methods -> controllers.
3. Implement unit tests (`DTO validation`, `self-leave owner/last-admin guards`, `PG error mapping`, `Redis eviction`).
4. Implement integration tests covering all **14** cross-cutting security scenarios (concurrent `Promise.all` ownership transfers, Redis outage fail-closed, Tenant B session continuity, role-change race).
5. Run `npm run check:no-orm`, `npm run lint`, `npm run typecheck`, `npm run test:unit`, `npm run test:integration`, `npm run db:migrate:status`, `git diff --check`.
6. Write Stage 4D-05 implementation & test reports, selectively commit, push, and verify PR CI.

---

## 4. Acceptance Criteria
- All 4 endpoints implemented with strict validation and Swagger documentation.
- Zero changes to migrations `0001`–`0011`.
- All 14 security scenarios verified by automated tests.
- All quality gates pass cleanly.
