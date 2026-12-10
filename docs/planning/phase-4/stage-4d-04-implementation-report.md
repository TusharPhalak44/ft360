# Stage 4D-04 Implementation Report

## 1. Implementation Scope
Completed Stage 4D-04 (Roles, Custom Permissions, Member Metadata & Onboarding Step 4) on `feature/phase-4d-04-roles-metadata-onboarding` from `origin/development` (`7b7818630abdecae7fbcc79ff663663833c35329`).

## 2. Files Created & Modified
- **Created:**
  - `apps/api/src/modules/roles/roles.module.ts`
  - `apps/api/src/modules/roles/roles.controller.ts`
  - `apps/api/src/modules/roles/roles.service.ts`
  - `apps/api/src/modules/roles/roles.dto.ts`
  - `apps/api/test/unit/phase4d-04-roles-metadata-onboarding.spec.ts`
  - `apps/api/test/integration/phase4d-04-roles-metadata-onboarding.int-spec.ts`
- **Modified:**
  - `packages/shared-types/src/index.ts` — Added `RoleDetailPayload`, `CreateRoleRequest`, `UpdateRoleRequest`, `DeleteRoleResponsePayload`, `UpdateMemberRolesRequest`, `UpdateMemberRolesResponsePayload`, `UpdateMemberMetadataRequest`, `UpdateMemberMetadataResponsePayload`, `OnboardingTeamInviteInput`, and `emittedInvitations` on `TenantOnboardingStatePayload`.
  - `apps/api/src/app.module.ts` — Registered `RolesModule`.
  - `apps/api/src/modules/foundation-db/rbac.repository.ts` — Added `updateRole`, `listRolePermissions`, `revokePermissionFromRole`.
  - `apps/api/src/modules/foundation-db/tenant-membership.repository.ts` — Added `lockMembershipForUpdate`, `membershipHoldsProtectedAdminRole`, `updateMembershipMetadata`.
  - `apps/api/src/modules/tenant-memberships/*` — Added `PATCH :membershipId` and `PUT :membershipId/roles` + `TenantAuditModule` integration.
  - `apps/api/src/modules/tenant-invitations/tenant-invitations.service.ts` — Extracted `issueInvitationInTransaction` and `dispatchPreparedInvitation`.
  - `apps/api/src/modules/tenant-onboarding/*` — Wired `invitations[]` on `team-invites` step atomically with post-commit outbox dispatch.

## 3. Database Routines Reused
- `public.fn_tenant_replace_member_roles` (`0010`)
- `public.fn_role_is_protected_admin` (`0010`)
- `public.fn_tenant_issue_or_resend_invitation` & `public.fn_tenant_enqueue_invitation_email_outbox` (`0010`)
- Triggers: `trg_roles_protect_system_roles`, `trg_role_permissions_protect_system_and_custom`, `trg_role_permissions_prevent_last_admin_removal`, `trg_roles_z_prevent_delete_in_use`, `trg_tenant_memberships_immutability` (`0010`).

## 4. Updated Stage 4D Roadmap Status
- **Completed:** `4D-00`, `4D-01`, `P1-02`, `4D-02`, `4D-04` (including `4D-03` Step 4 onboarding).
- **Remaining:** `4D-05` (Member Status Lifecycle, Self-Leave & Primary Ownership Transfer), `4D-06` (Bulk CSV Invites, Analytics, Activity & Scheduled Expiration).

## 5. Known Limitations
- `4D-05` (suspend/reactivate/revoke, self-leave, ownership transfer) and `4D-06` (bulk CSV, analytics) are not part of Stage 4D-04.
- GitHub Actions CI has not run on this branch yet until pushed and opened as a PR.
