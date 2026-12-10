# Stage 4D-04 Architecture — Roles, Custom Permissions, Member Metadata & Onboarding Step 4

## 1. Scope & Baseline
- **Branch:** `feature/phase-4d-04-roles-metadata-onboarding`
- **Baseline:** `origin/development` @ `7b7818630abdecae7fbcc79ff663663833c35329`
- **Migrations:** Zero new SQL migrations required; reuses Migration `0010` (`0001`–`0011` unchanged).

## 2. Role & Permission Governance (`RolesModule`)
`RolesModule` (`apps/api/src/modules/roles/`) exposes workspace RBAC governance behind `TenantTransactionManager.withVerifiedMemberTransaction`:
- `GET /api/v1/workspace/permissions` (`TenantMembershipGuard`, `TenantPermissionGuard`, `rbac:roles:read`) — Lists `TENANT` and `PORTAL` permissions only (`PLATFORM` excluded).
- `GET /api/v1/workspace/roles` (`rbac:roles:read`) — Lists tenant roles.
- `GET /api/v1/workspace/roles/:roleId` (`rbac:roles:read`) — Returns role metadata, granted permissions, and `RoleUsageSummary`.
- `POST /api/v1/workspace/roles` (`TenantMembershipGuard`, `TenantAdminGuard`, `rbac:roles:manage`) — Validates `permissionIds` against assignable permissions, creates custom role (`is_system_role = FALSE`, `dataAccessScope` in `'OWN' | 'TEAM' | 'TENANT'`), grants permissions (enforcing `GRANT_SUBSET_VIOLATION` and `tenant:admins:manage` via Migration `0010` triggers), and writes `TENANT_ROLE_CREATED` audit (`resourceType: 'ROLE_ASSIGNMENT'`).
- `PATCH /api/v1/workspace/roles/:roleId` (`rbac:roles:manage`) — Blocks system roles (`403 SYSTEM_ROLE_IMMUTABLE`), inserts new permissions before removing revoked permissions so `trg_role_permissions_prevent_last_admin_removal` never sees a transient 0-admin window, and writes `TENANT_ROLE_UPDATED`.
- `DELETE /api/v1/workspace/roles/:roleId` (`rbac:roles:manage`) — Blocks system roles (`403`) and in-use roles (`409 ROLE_IN_USE` via `trg_roles_z_prevent_delete_in_use`), and writes `TENANT_ROLE_DELETED`.

## 3. Member Metadata & Role Replacement (`TenantMembershipsModule`)
- `PATCH /api/v1/workspace/members/:membershipId` (`TenantMembershipGuard`, `TenantAdminGuard`, `tenant:members:manage`):
  - `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`) rejects protected fields (`isPrimaryOwner`, `tenantId`, `userId`, `status`, `createdAt`).
  - Locks membership `FOR UPDATE`, rejects `REVOKED` memberships (`422`), rejects non-`INTERNAL` `membershipType` on primary owners or protected-admin holders (`422`), updates `(job_title, employee_code, membership_type)`, maps unique `employee_code` conflict to `409 EMPLOYEE_CODE_CONFLICT`, and records `TENANT_MEMBER_UPDATED`.
- `PUT /api/v1/workspace/members/:membershipId/roles` (`TenantMembershipGuard`, `TenantAdminGuard`, `tenant:roles:assign`):
  - Delegates atomically to `public.fn_tenant_replace_member_roles` (Migration `0010`), enforcing `tenant:admins:manage` when touching admin roles, `GRANT_SUBSET_VIOLATION`, `PRIMARY_OWNER_PROTECTED`, `LAST_TENANT_ADMIN_PROTECTED` (`FOR UPDATE` tenant lock), and mandatory `correlation_id` audit (`TENANT_MEMBER_ROLES_UPDATED`).

## 4. Onboarding Step 4 (`team-invites`)
`TenantOnboardingModule` imports `TenantInvitationsModule` and executes `issueInvitationInTransaction` inside the **same** PostgreSQL transaction as `TenantOnboardingRepository.updateStep`:
- Batch-validates duplicate emails (`DUPLICATE_INVITATION_EMAIL_IN_BATCH`), rejects invitations on non-`team-invites` steps or when `skipped: true`.
- If any invitation fails (e.g. self-invite, duplicate pending invite, insufficient permission), the entire transaction rolls back so onboarding state cannot falsely advance.
- Optimistic locking (`expectedVersion`) rejects stale/duplicate submissions with `409 ONBOARDING_VERSION_CONFLICT`.
- Post-commit, `dispatchPreparedInvitation` enqueues `TENANT_INVITATION` outbox jobs onto BullMQ.
