# FunnelTrack360 — Stage 4D-01: Tenant Membership Directory & API Boundary Implementation

**Date:** 2026-12-07
**Branch:** `feature/phase-4d-01-membership-directory-api` (branched from `origin/development` @ `f52b948e11a96c3bbb25e7392d6f23a68d6a74a5`)
**Status:** Implemented & Verified

---

## 1. Objective

Stage 4D-01 establishes clean **Controller -> Application Service -> Repository -> PostgreSQL Security Routine** boundaries for tenant membership operations and exposes the Stage 4D-01 **Tenant Membership Directory APIs** reusing Migration `0010` security routines without modifying historical migrations (`0001`–`0010`).

---

## 2. Scope

### Included in Stage 4D-01
1. **Task A — Controller SQL Extraction (`P0-01`):**
   - Extracted raw SQL, `TenantTransactionManager`, `RbacRepository`, and `AuthRepository` dependencies out of `WorkspaceBoundaryController` and `PlatformBoundaryController` into dedicated Application Services and Repositories.
2. **Task B — Tenant Membership Directory APIs (`TenantMembershipsModule`):**
   - `GET /api/v1/workspace/members` (`#15`) — paginated, filterable workspace member directory.
   - `GET /api/v1/workspace/members/:membershipId` (`4D-EX-01`) — single-member detail read.
   - Added `TenantMemberDirectoryPagePayload` to `@ft360/shared-types`.
   - Preserved microsecond precision on `created_at` in `TenantMembershipRepository.listWorkspaceMembers` so keyset cursor pagination `(tm.created_at, tm.id) < (p_cursor_created_at, p_cursor_id)` works accurately even when multiple memberships are created within the same millisecond.

### Explicitly Out of Scope
- Membership metadata/status/role mutations (`4D-02`–`4D-06`), subscription plans, module catalog/entitlements, domain event bus, HRMS/CRM/Sales modules, and shared-storage refactoring (`P1-02`).

---

## 3. Architecture & Controller Extraction Details

| Layer | Workspace Boundary | Platform Boundary | Tenant Memberships |
|---|---|---|---|
| **Controller** | `WorkspaceBoundaryController` (injects only `WorkspaceBoundaryService`) | `PlatformBoundaryController` (injects only `PlatformBoundaryService`) | `TenantMembershipsController` (injects only `TenantMembershipsService`) |
| **Application Service** | `WorkspaceBoundaryService` | `PlatformBoundaryService` | `TenantMembershipsService` |
| **Repository** | `WorkspaceBoundaryRepository`, `RbacRepository`, `AuthRepository` | `PlatformBoundaryRepository`, `AuthRepository` | `TenantMembershipRepository` (`FoundationDbModule`) |

- `WorkspaceBoundaryController` (`GET /api/v1/workspace/context`, `GET /api/v1/workspace/admin/auth-logs`, `GET /api/v1/workspace/admin/rbac-posture`) and `PlatformBoundaryController` (`GET /api/v1/platform/auth/overview`, `GET /api/v1/platform/audit/auth-logs`) preserve identical routes, guards, permissions, and response payloads with zero SQL or repository imports in controllers.

---

## 4. API Contracts (`TenantMembershipsController`)

### `GET /api/v1/workspace/members`
- **Guards:** `UntrustedTenantInputGuard` -> `JwtAuthGuard` -> `TenantMembershipGuard` -> `TenantPermissionGuard` (`@RequirePermissions('tenant:members:read')`)
- **Query DTO (`ListWorkspaceMembersQueryDto`):**
  - `status?: 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED'`
  - `roleId?: string` (UUID)
  - `membershipType?: 'INTERNAL' | 'CLIENT_PORTAL' | 'PARTNER'`
  - `search?: string` (`maxLength: 100`, trimmed, case-insensitive match via SQL `$param`)
  - `cursor?: string` (opaque base64url JSON `{ createdAt, id }`, `maxLength: 256`)
  - `limit?: number` (`1..100`, default `25`)
- **Response (`200 OK`):** `ApiSuccessResponse<TenantMemberDirectoryPagePayload>` (`{ items: TenantMemberDirectoryItem[], nextCursor: string | null }`).
- **Errors:** `400 VALIDATION_ERROR` / `INVALID_CURSOR` / `UNTRUSTED_TENANT_INPUT_REJECTED`, `401 MISSING_OR_INVALID_AUTH_SESSION`, `403 INSUFFICIENT_TENANT_PERMISSIONS` / `MEMBER_DIRECTORY_RESTRICTED` / `TENANT_MEMBERSHIP_DENIED`.

### `GET /api/v1/workspace/members/:membershipId`
- **Guards:** Same as above (`@RequirePermissions('tenant:members:read')`)
- **Params:** `membershipId` (`ParseUUIDPipe`)
- **Response (`200 OK`):** `ApiSuccessResponse<TenantMemberDetailPayload>`
- **Errors:** `400`, `401`, `403 MEMBER_DIRECTORY_RESTRICTED` / `INSUFFICIENT_TENANT_PERMISSIONS`, `404 MEMBERSHIP_NOT_FOUND`.

---

## 5. Database Routine Reuse, Authorization, Tenant Security & Audit

- **Database Routines Reused (Migration `0010`):**
  - `public.fn_tenant_list_workspace_members(UUID, VARCHAR, UUID, VARCHAR, TEXT, TIMESTAMPTZ, UUID, INTEGER)`
  - `public.fn_tenant_get_workspace_member_detail(UUID, UUID)`
- **Authorization & D4 Privacy Gate:**
  - `TenantPermissionGuard` enforces `tenant:members:read` (logging `AUTH_TENANT_PERMISSION_DENIED` on failure).
  - Inside PG `SECURITY DEFINER` routines, callers lacking `tenant:members:manage` are blocked with `403 MEMBER_DIRECTORY_RESTRICTED` when `tenant_settings.allow_member_directory_view = FALSE`, and when `TRUE` see `ACTIVE` members only with `employeeCode`, `phoneE164`, `invitedByUserId`, `suspendedAt`, `revokedAt`, `statusReason`, and `effectivePermissions` masked (`null` / `[]`).
  - Cross-tenant `membershipId` lookups return `404 MEMBERSHIP_NOT_FOUND`.
  - No password hashes, invitation token hashes, or session secrets are selected or returned.
- **Audit Behavior:** Read-only directory endpoints execute inside `TenantTransactionManager.withVerifiedMemberTransaction` without inventing extra audit writes; permission denials continue to record `AUTH_TENANT_PERMISSION_DENIED` in `auth_audit_logs` with `correlationId`.

---

## 6. Known Limitations / Deferred Work

- `PATCH /api/v1/workspace/members/:membershipId` (member metadata mutation) and invitation/role CRUD endpoints remain scoped to subsequent Stage 4D milestones (`4D-02`–`4D-06`).
- Pre-existing `@Global()` `AuthModule` coupling (`P2-01`) and shared storage extraction (`P1-02`) remain out of scope for Stage 4D-01 per directive.
