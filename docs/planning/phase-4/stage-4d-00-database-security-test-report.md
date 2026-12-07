# FunnelTrack360 — Stage 4D-00 Database & Security Foundation Test & Verification Report

**Branch:** `feature/phase-4d-00-database-security-foundation` (HEAD `e91bfd8e60270746d1c905f7a591568de76c6e2f`)
**Environment:** Windows 11, Node.js v20.11.1, npm 10.9.0, PostgreSQL 18.0 (`127.0.0.1:5432`), Redis 8 (`127.0.0.1:6379` supervised via `scripts/infra.mjs daemon`)
**Verification Date:** 2026-12-04 (`task-8074` post-`P1-01` remediation run)

---

## 1. Original Failures & Diagnostic Investigation

### 1.1 Abnormal Full Integration Termination (`1073807364`)
- **Observed Symptom:** Earlier `npm run test:integration` (`task-7664`) exited with Windows process code `1073807364` (`0x40010004`, Windows `DBG_TERMINATE_PROCESS`) after executing 3 of 11 suites (`phase4d-00` PASS, `phase4a` FAIL, `phase4b-tenant-registration-api` PASS).
- **Root Cause:**
  1. Supervisor server restart (`2026-12-02T22:31:20Z`) forcefully terminated running background tasks with exit code `1073807364`.
  2. Subsequent Windows runs (`task-7754`, `task-7784`) failed immediately with `ioredis` `Error: Connection is closed.` / BullMQ `AggregateError` because `npm run infra:up` launches portable `redis-server.exe` inside a short-lived shell Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), so Windows terminated Redis as soon as `infra:up` exited.
- **Resolution:** Executed `node scripts/infra.mjs daemon` as a persistent background supervisor (`task-7787`), keeping both PostgreSQL 18 and Redis 8 live across all subsequent commands (`infra:ps` confirmed `RUNNING` before and after every suite).

### 1.2 Migration Checksum Command Exit Code `1` (`STEP 0`)
- **Observed Symptom:** Prior checksum verification command exited with code `1`.
- **Root Cause:** Inline verification query referenced non-existent column `checksum` (`PostgreSQL 42703: column "checksum" does not exist`) whereas [migration-runner.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/database/migrations/migration-runner.ts#L124-L144) stores checksums in `public.schema_migrations.checksum_sha256` (LF-normalized UTF-8 SHA-256).
- **Confirmation:** Re-querying `checksum_sha256` confirmed all 10 migrations (`0001`–`0010`) matched disk byte-for-byte (`crlf=false`, `match=true`).

### 1.3 Prior Focused & Historical Regression Failures Uncovered & Resolved
1. **System Role Delete Trigger Precedence (`phase2-database-foundation-rls.int-spec.ts:747`):** PostgreSQL runs multiple `BEFORE DELETE` triggers alphabetically. `trg_roles_prevent_delete_in_use` (`23503 ROLE_IN_USE`) previously ran before `trg_roles_protect_system_roles` (`42501 SYSTEM_ROLE_IMMUTABLE`), returning `23503` instead of `42501` when attempting to delete an assigned system role.
   - **Fix:** Renamed trigger to `trg_roles_z_prevent_delete_in_use` in [0010_tenant_membership_invitation_security.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0010_tenant_membership_invitation_security.up.sql#L159-L162) and [0010_tenant_membership_invitation_security.down.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0010_tenant_membership_invitation_security.down.sql#L384-L385), and added explicit regression assertion in `4D00-ROLE & FK-REF`.
2. **Hardcoded `0009` Top-Migration Rollback Assumptions:**
   - [phase4a-database-integrity-and-audit.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4a-database-integrity-and-audit.int-spec.ts#L125-L157), [phase3-auth-workflows.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase3-auth-workflows.int-spec.ts#L60-L73), and [phase4b-registration-routines.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4b-registration-routines.int-spec.ts#L1013-L1047) hardcoded `0009_phase4b_tenant_registration_routines` as the top migration in `rollbackLatest()` assertions.
   - **Fix:** Updated all three suites to dynamically resolve migration ranges via `runner.discoverMigrations()` from each suite's anchor version (`0006`, `0007`, `0009`) through the latest migration, preserving all original schema, permission, routine-removal, and data-preservation assertions without hardcoding `0010`.
3. **Expired Invitation Fixture Check Constraint (`phase4d-00-database-security.int-spec.ts:1276-1284`):** Updating only `expires_at` into the past violated `0008` `chk_ti_expiry_order` (`expires_at > created_at`). Backdated `created_at` and `last_sent_at` alongside `expires_at` (`NOW() - INTERVAL '2 days'`, `expires_at = NOW() - INTERVAL '5 minutes'`).
4. **Hardened Security Edge Cases Fixed During Audit:**
   - `fn_invitation_accept_existing_user`: cleared stale `public.user_role_assignments` on revoked/invited memberships prior to restoring `ACTIVE` status so re-invited former admins cannot resurrect privileged roles or trip non-`INTERNAL` admin guards.
   - Added `SET search_path = pg_catalog, public, pg_temp` to `fn_mask_email` and `trigger_protect_membership_immutability`, plus `OWNER TO ft360_migrator` and `REVOKE ALL ... FROM PUBLIC` on `trigger_protect_membership_immutability`.
5. **`P1-01` Mandatory Audit Correlation ID Enforcement:**
   - Independent review identified that `fn_tenant_replace_member_roles`, `fn_tenant_issue_or_resend_invitation`, and `fn_tenant_revoke_invitation` accepted `p_correlation_id UUID DEFAULT NULL` and skipped `tenant_audit_logs` when `NULL`, while `RbacRepository.replaceMemberRolesViaRoutine` left `correlationId` optional and `auditLogId` nullable.
   - **Fix:** Added pre-mutation `IF p_correlation_id IS NULL THEN RAISE EXCEPTION 'VALIDATION_ERROR: correlation_id is required' USING ERRCODE = '22023'; END IF;` guards in all three SQL routines, removed the `IF p_correlation_id IS NOT NULL` wrappers so audit inserts are mandatory and roll back atomically on failure, tightened `RbacRepository.replaceMemberRolesViaRoutine` (`correlationId: string`, `auditLogId: string`), and added negative `NULL correlationId`, positive `audit_log_id`, and simulated audit-failure rollback tests in `phase4d-00-database-security.int-spec.ts` and `phase4d-00-database-security.spec.ts`.

---

## 2. Verification Matrix (Post-`P1-01` Final-Edit Execution)

Every check below ran **after** the final `P1-01` code, SQL, and test edits (`task-8074` + `infra:ps`) with zero skipped or relaxed assertions:

| Check | Exact Command | Exit Code | Duration | Result Summary |
|---|---|---|---|---|
| Focused 4D-00 Integration | `npm run test:integration --workspaces=false --prefix apps/api -- test/integration/phase4d-00-database-security.int-spec.ts --verbose` | `0` | `106.79 s` | **1/1 suite, 4/4 tests PASSED** (`0` failed, `0` skipped; Jest `83.699 s`) |
| Zero-ORM Boundary | `npm run check:no-orm` | `0` | `7.09 s` | PASSED (`0` ORM packages, strict `pg.Pool` boundaries verified) |
| Workspace Lint | `npm run lint` | `0` | `50.76 s` | PASSED (`check:no-orm`, `@ft360/api`, `@ft360/web`, `0` errors) |
| TypeScript Check | `npm run typecheck` | `0` | `73.66 s` | PASSED (`@ft360/shared-types` build + `typecheck` across `shared-types`, `api`, `web`) |
| Full Unit Regression | `npm run test:unit` | `0` | `81.06 s` | **10/10 suites, 205/205 tests PASSED** (`0` failed, `0` skipped; Jest `70.753 s`) |
| Full Integration Regression | `npm run test:integration` | `0` | `129.98 s` | **11/11 suites, 85/85 tests PASSED** (`0` failed, `0` skipped; Jest `120.738 s`) |
| Migration Cycle + Status | `npm run db:migrate:rollback` -> `npm run db:migrate` -> `npm run db:migrate:status` | `0` | `42.82 s` | Rolled back `0010`, re-applied `0010`, `0001`–`0010` `APPLIED` |
| Checksum Audit | Inline PG/Disk SHA-256 verification script | `0` | `0.58 s` | All 10 `checksum_sha256` matched (`0010` = `d4839af6cb3a3251abb688b1b6a337f96841cfc9e2bdc26fcc5c4c731272a76a`) |
| Diff Hygiene Check | `git diff --check` | `0` | `0.22 s` | PASSED (`0` whitespace errors; CRLF/LF warning only on `apps/web/tsconfig.json`) |
| Infra Health & Cleanup Check | `npm run infra:ps` + `pg_trigger`/`pg_proc` scan | `0` | `~8 s` | PostgreSQL 18 (`127.0.0.1:5432`) & Redis 8 (`127.0.0.1:6379`) `RUNNING`; `0` leftover test triggers/functions |
| Historical SQL Check | `git diff --name-only -- db/migrations/000*` | `0` | `<1 s` | Empty output (`0001`–`0009` untouched) |

*Non-fatal environment notices observed in Jest unit output:* AWS SDK v3 Node.js 20 deprecation notice (`NodeVersionSupportWarning`), Jest worker force-exit notice, and expected test-simulated Redis failure logs in negative cache-outage test cases. `@ft360/web` Next.js production `npm run build` (`109.41 s` in the prior pre-remediation run) was not re-run after `P1-01` since `@ft360/web` files were untouched (`typecheck` verified all 3 workspaces cleanly).

---

## 3. Detailed Test Evidence

### 3.1 Focused Stage 4D-00 Integration Results (`phase4d-00-database-security.int-spec.ts`)
- `4D00-MIG & SEC-DEF` (`731 ms`):
  - Verified `0001`–`0010` applied in `public.schema_migrations`.
  - Audited all 15 Stage 4D-00 `SECURITY DEFINER` routines (`ft360_migrator` ownership, `prosecdef = true`, `search_path = pg_catalog, public, pg_temp`, `PUBLIC` execute revoked).
  - Verified hardened `SECURITY INVOKER` helpers/triggers (`fn_mask_email`, `trigger_protect_membership_immutability`, `trigger_protect_system_roles`, `trigger_protect_role_permissions`, `trigger_guard_role_assignment_escalation`) carry fixed `search_path` and revoked `PUBLIC` execute.
  - Verified as `ft360_app`: `SELECT token_hash FROM public.tenant_invitations` denied (`42501`), direct `DELETE FROM public.tenant_invitations` denied (`42501`), and direct calls to `fn_role_is_protected_admin` / `fn_actor_has_permission` denied (`42501`).
- `4D00-ROLE & FK-REF` (`4961 ms`):
  - Verified `ft360_app` cannot update system role names (`42501`), cannot delete assigned system roles (`42501` taking precedence over `23503`), cannot spoof `is_system_role = TRUE` inserts (`42501`), and cannot mutate system `role_permissions` (`42501`).
  - Verified delegated role manager (`rbac:roles:manage`, `tenant:roles:assign`) is blocked from grant-subset escalations (`tenant:admins:manage`, `tenant:settings:manage`) via direct SQL (`42501`) and via `fn_tenant_replace_member_roles` (`42501`), and ordinary members cannot assign roles (`42501`).
  - Verified `fn_tenant_replace_member_roles` / `RbacRepository.replaceMemberRolesViaRoutine` rejects `NULL correlationId` pre-mutation (`22023 VALIDATION_ERROR: correlation_id is required`) leaving existing `user_role_assignments` and audit counts untouched, records `TENANT_MEMBER_ROLES_UPDATED` with non-null `auditLogId` on valid swaps, and rolls back assignment changes atomically if `INSERT INTO public.tenant_audit_logs` fails (`40001`).
  - Verified external (`PARTNER`) memberships cannot receive custom roles holding `tenant:admins:manage`, and custom roles assigned to `PARTNER` cannot later gain `tenant:admins:manage` (`42501`).
  - Verified `ROLE_IN_USE` (`23503`) blocks deletion of custom roles referenced by assignments, then permits deletion once unreferenced.
  - Verified concurrent deletion race of two custom-admin (`tenant:admins:manage`, non-`tenant_admin` slug) holders serializes safely: 1 succeeds, 1 aborts (`42501 LAST_TENANT_ADMIN_PROTECTED`).
- `4D00-INV-LIFE` (`6176 ms`):
  - Verified `fn_tenant_issue_or_resend_invitation` (issue and resend) and `fn_tenant_revoke_invitation` reject `NULL` `p_correlation_id` under `ft360_app` (`22023 VALIDATION_ERROR: correlation_id is required`) before inserting/updating invitations or emitting audit rows, return non-null `audit_log_id` persisted in `tenant_audit_logs` on valid calls, and roll back cleanly if `INSERT INTO public.tenant_audit_logs` fails (`40001`).
  - Verified authorization & anti-abuse gates (`member` blocked `42501`, self-invite blocked `22023`, external admin invite blocked `22023`), duplicate `PENDING` rejection (`23505`), resend cooldown (`22023`) -> cooldown bypass rotating token hash & incrementing `resend_count`, `ROLE_IN_USE` (`23503`) while referenced by pending invitation.
  - Verified stale pre-resend token preview rejected (`22023`), rotated hash preview returns masked email `e***@phase4d00.test` and `existingAccountDetected: true`.
  - Verified wrong-mailbox accept & decline blocked (`42501`) leaving invitation pending.
  - Verified recipient inbox (`fn_invitation_list_for_authenticated_user`), existing-user acceptance, replay rejection (`22023`), recipient decline (`DECLINED`), post-decline accept rejection (`22023`), and admin revocation (`REVOKED` -> preview rejected `22023`).
  - Verified concurrent `fn_invitation_accept_new_user` race (1 succeeds, 1 rejects `22023`), and global email race (`23505`) leaving existing `PENDING` invite unburned.
  - Verified expired invitation rejection across preview, existing-user accept, new-user accept, and decline (`22023`), unscoped global `fn_tenant_expire_stale_invitations(NULL)` denial for `ft360_app` (`42501`), and tenant-scoped expiry sweep returning `>= 1`.
  - Verified cross-tenant Beta Owner `tenant_invitations` RLS yields `0` rows and cross-tenant issue/revoke calls reject (`42501`).
  - Verified revoking a member and re-inviting as `PARTNER` (`member`) clears old roles cleanly (non-resurrection).
  - Verified audit events (`CREATED`, `RESENT`, `ACCEPTED`, `DECLINED`, `REVOKED`) with zero raw tokens leaked.
- `4D00-DIR & 4D00-SESS` (`2155 ms`):
  - Verified member directory default privacy (`42501 MEMBER_DIRECTORY_RESTRICTED`), enabled-directory view returning `ACTIVE` only with sensitive fields nulled (`statusReason`, `employeeCode`), and non-`ACTIVE` filter returning empty for non-managers.
  - Verified multi-tenant isolation: suspending Tenant Alpha membership evicts only `sidA` Redis `sess` key (zero `revoked_sess` tombstone), denies Tenant Alpha workspace context while preserving `/auth/me` and uninterrupted `200 OK` on `sidB` in Tenant Beta.
  - Verified cross-tenant `listWorkspaceMembers`, `getWorkspaceMemberDetail`, and `transitionMemberStatus` calls reject (`42501`).
  - Verified Layer 2 PostgreSQL `fn_auth_validate_session` returns `activeTenantStatus = 'SUSPENDED'` and HTTP guard rejects with `403 TENANT_SUSPENDED_OR_INACTIVE` even when Redis throws simulated outages (`getAuthJson`/`setAuthJson` failing), plus direct `REVOKED` membership rejects `403 TENANT_MEMBERSHIP_INACTIVE` under Redis outage.

### 3.2 Full Integration Test Suite Breakdown (`npm run test:integration`, 11/11 Suites, 85/85 Tests)

| Suite | Status | Runtime |
|---|---|---|
| `test/integration/phase4d-00-database-security.int-spec.ts` | PASS | `40.053 s` |
| `test/integration/phase2-database-foundation-rls.int-spec.ts` | PASS | `16.863 s` |
| `test/integration/phase4b-tenant-registration-api.int-spec.ts` | PASS | `9.764 s` |
| `test/integration/phase4b-registration-routines.int-spec.ts` | PASS | `12.665 s` |
| `test/integration/phase4c-organization-branding.int-spec.ts` | PASS | `5.844 s` |
| `test/integration/phase4a-database-integrity-and-audit.int-spec.ts` | PASS | `8.674 s` |
| `test/integration/phase4b-onboarding-and-settings.int-spec.ts` | PASS | `<5 s` (no Jest slow-test tag) |
| `test/integration/phase3-security-remediation.int-spec.ts` | PASS | `6.632 s` |
| `test/integration/phase3-auth-negative-security.int-spec.ts` | PASS | `5.036 s` |
| `test/integration/phase3-auth-workflows.int-spec.ts` | PASS | `6.194 s` |
| `test/integration/foundation-stack-and-rls.int-spec.ts` | PASS | `<5 s` (no Jest slow-test tag) |
| **Total (`11` suites / `85` tests)** | **ALL PASSED** | **`120.738 s` (Jest) / `129.98 s` (command)** |

---

## 4. Security Review & PG Catalog Evidence

- **All 23 functions/triggers in Migration `0010`** inspected directly in `pg_proc`:
  - `owner = ft360_migrator` on 23/23.
  - `proconfig = ['search_path=pg_catalog, public, pg_temp']` on 23/23.
  - `has_function_privilege('public', oid, 'EXECUTE') = false` on 23/23.
  - `has_function_privilege('ft360_app', oid, 'EXECUTE') = false` on internal helpers (`fn_actor_has_permission`, `fn_role_is_protected_admin`) and all 7 trigger functions; `true` strictly on the 13 client/API routines + `fn_mask_email`.
- **RLS & Ownership Invariant:** All `22` non-migration public tables owned by `ft360_migrator` with `relrowsecurity = true` and `relforcerowsecurity = true`.
- **Review Findings Status:** **0 P0** blocking security findings; **0 unresolved P1** findings (`P1-01` remediated and verified cleanly in `task-8074` — see [stage-4d-00-final-review-report.md](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/docs/planning/phase-4/stage-4d-00-final-review-report.md)).

---

## 5. Remaining Limitations & Clean-Tree Notes

- NestJS membership/invitation/role API endpoints (`4D-01` – `4D-06`), `TENANT_INVITATION` email delivery template/worker wiring, bulk import/export schema (`4D-06`), and frontend pages remain outside Stage `4D-00` scope.
- `npm run test:e2e` was not executed during this local Stage `4D-00` verification pass (`test:unit` `205/205` and `test:integration` `85/85` executed and passed).
- Working tree retains the three local Windows compatibility files (`package.json`, `apps/api/package.json`, `package-lock.json`) and unrelated Phase 4 planning documents (excluded from PR staging), plus the background infra daemon (`task-7787`) keeping local PG 18 + Redis 8 active. Generated `.next-build` edits (`apps/web/next-env.d.ts`, `apps/web/tsconfig.json`) were restored to baseline `HEAD` during final PR preparation.
