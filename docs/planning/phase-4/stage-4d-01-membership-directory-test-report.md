# FunnelTrack360 — Stage 4D-01: Membership Directory & API Boundary Test Report

**Date:** 2026-12-07
**Branch:** `feature/phase-4d-01-membership-directory-api`
**Infrastructure:** Local PostgreSQL 18 (`127.0.0.1:5432`) + Redis 8 (`127.0.0.1:6379`) via `npm run infra:up`

---

## 1. Quality Gate & Verification Matrix

| Check | Command | Result | Scope / Counts |
|---|---|---|---|
| **Zero-ORM & Boundaries** | `npm run check:no-orm` | **PASS (`EXIT=0`)** | `0` ORM packages; frontend/backend & `pg.Pool` boundaries verified |
| **Lint** | `npm run lint` | **PASS (`EXIT=0`)** | `check:no-orm`, `@ft360/api`, `@ft360/web` |
| **Typecheck** | `npm run typecheck` | **PASS (`EXIT=0`)** | `@ft360/shared-types` build + `tsc --noEmit` across all 3 workspaces |
| **Unit Tests** | `npm run test:unit` | **PASS (`EXIT=0`)** | **`11/11` suites, `216/216` tests passed** (`47.148 s`), `0` skipped (includes `phase4d-01-membership-directory.spec.ts`) |
| **Full Integration Suite** | `npm run test:integration --workspace=@ft360/api` | **PASS (`EXIT=0`)** | **`12/12` suites, `92/92` tests passed** (`108.567 s`, `0` skipped; includes `4D-01` + `4D-00`) |
| **Migration Status** | `npm run db:migrate:status` | **PASS (`EXIT=0`)** | `0001`–`0010` all `APPLIED`; `0` pending or modified historical migrations |
| **Git Whitespace Check** | `git diff --check` | **PASS (`EXIT=0`)** | `0` whitespace errors |

---

## 2. Stage 4D-01 Coverage Summary

### Unit Tests (`apps/api/test/unit/phase4d-01-membership-directory.spec.ts`)
- `ListWorkspaceMembersQueryDto` validation (`status`, `roleId`, `membershipType`, `search`, `limit`).
- `WorkspaceBoundaryService` & `WorkspaceBoundaryController` delegation (`getWorkspaceContext`, missing org `NotFoundException`, `listTenantAuthLogs` limit clamping, `getRbacPosture`).
- `PlatformBoundaryService` & `PlatformBoundaryController` delegation (`getOverview` metrics parsing, `listPlatformAuthLogs` limit clamping).
- `TenantMembershipsService` & `TenantMembershipsController` (`listWorkspaceMembers` cursor encoding/decoding, `400 INVALID_CURSOR`, PG `42501` -> `403 MEMBER_DIRECTORY_RESTRICTED` mapping, `getWorkspaceMemberDetail`, `404 MEMBERSHIP_NOT_FOUND`, `401` on missing context).

### Integration Tests (`apps/api/test/integration/phase4d-01-membership-directory.int-spec.ts`)
- **Task A Regression:** `GET /api/v1/workspace/context`, `GET /api/v1/workspace/admin/auth-logs`, `GET /api/v1/workspace/admin/rbac-posture`, `GET /api/v1/platform/auth/overview`, `GET /api/v1/platform/audit/auth-logs`.
- **Task B Security & Functionality Matrix:**
  - Unauthenticated (`401`) and tenant-unbound (`401`) fail-closed behavior.
  - Permission enforcement (`403 INSUFFICIENT_TENANT_PERMISSIONS` without `tenant:members:read`) and untrusted `tenantId` query rejection (`400 UNTRUSTED_TENANT_INPUT_REJECTED`).
  - Admin listing across all statuses, `search`/`status` filters, microsecond-accurate keyset cursor pagination (`limit=2` across 4 members with 0 duplicates/omissions), and `400 INVALID_CURSOR`.
  - Admin member detail (`phoneE164`, `employeeCode`, `effectivePermissions`), zero sensitive field leakage (`password_hash`, `token_hash`), and cross-tenant isolation (`404 MEMBERSHIP_NOT_FOUND`).
  - `D4` privacy gate: `allow_member_directory_view = FALSE` -> `403 MEMBER_DIRECTORY_RESTRICTED`; `TRUE` -> non-managers see `ACTIVE` members only with admin-only fields masked (`null`/`[]`), and `404` for non-`ACTIVE` member details.

---

## 3. Limitations

- Playwright browser E2E tests (`test:e2e`) were not executed as Stage 4D-01 is a backend-only API and boundary-extraction milestone.
