# Platform P2 — Final Worker Security Hardening Report
## Scheduled Invitation Expiry Authorization & Privilege Boundary Audit

### 1. Baseline & Branch
- **`origin/development` Baseline SHA:** `f712df22c6645f68093c519984a686d0da9dcb98`
- **Feature Branch (PR #20):** `feature/platform-p2-worker-role-hardening`
- **Previous PR #20 Commit SHA:** `be9ed88f5944c9efd02b5bd07e3b03d504bb8e3c`

---

### 2. Original Vulnerability & PostgreSQL Reproduction
In Migration `0010`, `public.fn_tenant_expire_stale_invitations(p_tenant_id UUID, p_batch_size INTEGER)` gated global expiry (`p_tenant_id IS NULL`) on `session_user <> 'ft360_migrator' AND NOT public.app_is_super_admin()`.
`ScheduledInvitationExpiryService` set `set_config('app.is_super_admin', 'true', true)` before calling `fn_tenant_expire_stale_invitations(NULL, batchSize)`.

Direct PostgreSQL reproduction (`audit-expiry-auth.js`):
- `ft360_app` calling `fn_tenant_expire_stale_invitations(NULL, 5)` without GUC: **FAILED** (`PLATFORM_ADMIN_REQUIRED`).
- `ft360_app` calling `set_config('app.is_super_admin', 'true', false)` then `fn_tenant_expire_stale_invitations(NULL, 5)`: **SUCCEEDED** (`cnt=0`), proving GUC impersonation allowed `ft360_app` to execute cross-tenant global invitation expiry.
- `ft360_worker` calling `fn_tenant_expire_stale_invitations(NULL, 5)` without GUC: **FAILED** (`PLATFORM_ADMIN_REQUIRED`).

---

### 3. Role Permissions Before & After Remediation
- **Before (Migration `0010` + `0014`):**
  - `fn_tenant_expire_stale_invitations(UUID, INTEGER)` trusted `app.is_super_admin = 'true'` for global sweeps (`p_tenant_id IS NULL`).
- **After (Migration `0015`):**
  - `p_tenant_id IS NULL` (global sweep) requires `session_user IN ('ft360_worker', 'ft360_migrator')`, raising SQLSTATE `42501` (`PLATFORM_WORKER_ROLE_REQUIRED`) otherwise. `app.is_super_admin` is no longer checked.
  - `p_tenant_id IS NOT NULL` (tenant-scoped sweep) allows `session_user IN ('ft360_migrator', 'ft360_worker')` OR verified tenant context (`app.current_tenant_id() = p_tenant_id`, `app.current_user_id()`) with `tenant:invitations:manage` permission.
  - `REVOKE ALL ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) FROM PUBLIC;`
  - `GRANT EXECUTE ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) TO ft360_app, ft360_worker;`
  - Note on remaining `app_is_super_admin()` references: Other `fn_*` routines from Phases 3–4D (e.g. `fn_platform_transition_tenant_status`, `fn_auth_*`) remain unchanged in migrations `0001`–`0014` and continue to use their existing `TenantTransactionManager.withPlatformAdminTransaction` / `PlatformSuperAdminGuard` boundaries.

---

### 4. Migration Changes & Checksums
- **Added:**
  - `db/migrations/0015_worker_global_invitation_expiry_auth.up.sql`
  - `db/migrations/0015_worker_global_invitation_expiry_auth.down.sql`
- **Historical Migrations (`0001`–`0014`):** Unchanged (`git diff --name-only` empty).
- **Migration `0015` Verification (`task-10019`):**
  - `up -> rollback -> up -> status`: **PASS** (`0001`–`0015` all `APPLIED`).
  - SHA-256 Checksum: `19238b44b0b54e94806fdf4ccedd30250c73e27f54ed40657e09b0485ba80f98` (`MATCH: true`).

---

### 5. Application & Worker Changes
- Updated `apps/api/src/platform/events/scheduled-invitation-expiry.service.ts`:
  - Removed `set_config('app.is_super_admin', 'true', true)`.
  - Uses `WorkerTransactionHelper.withWorkerTransaction` (`WorkerDatabasePoolService`, connected strictly as `ft360_worker`), keeping `app.is_super_admin = 'false'`, `app.current_tenant_id = ''`, and `app.current_user_id = ''`.

---

### 6. Security & Regression Test Results
- **Test A (`ft360_app` negative checks):** Rejected on `fn_tenant_expire_stale_invitations(NULL, 50)` both without GUC and after `set_config('app.is_super_admin', 'true', false)` (`PLATFORM_WORKER_ROLE_REQUIRED`); 0 invitations expired.
- **Test B (`ft360_worker` positive checks):** `ScheduledInvitationExpiryService.expireStaleInvitations` expires stale invitations across tenants respecting `batchSize` (`1` then `50`), is idempotent on repeat (`expiredCount = 0`), and leaves active invitations `PENDING`.
- **Test C & D (Privilege boundaries & regressions):** `ft360_app` cannot `SET ROLE ft360_worker`; `ft360_worker` cannot `SET ROLE ft360_migrator`, `CREATE TABLE`, `SELECT` on `users`/`tenants`, or `DELETE` on `platform_event_outbox`; `FORCE RLS`, inbox lease fencing, and tenant-scoped `phase4d-00`/`phase4d-02` invitation workflows all pass.

---

### 7. Quality Gates Summary
- `npm run check:no-orm`: **PASS** (`task-10030`)
- `npm run lint`: **PASS** (`@ft360/api`, `@ft360/web`, `task-10030`)
- `npm run typecheck`: **PASS** (`@ft360/shared-types`, `@ft360/api`, `@ft360/web`, `task-10030`)
- `npm run build --workspace=@ft360/api`: **PASS** (`task-10030`)
- Full Unit Suite: **PASS** — **16/16 suites, 256/256 tests** (`98.892 s`, `task-10030`)
- Focused Platform P2 Integration (`--detectOpenHandles`, no `--forceExit`): **PASS** — **8/8 tests** (`53.403 s`, `task-10031`)
- Full Integration Suite (`--runInBand --forceExit`): **PASS** — **16/16 suites, 108/108 tests** (`330.768 s`, `task-10031`)
- `git diff --check`: **PASS**

---

### 8. Remaining Risks & Verdict
- **Remaining Risks:**
  - Full 16-suite integration runs pass `--forceExit` due to open handles in pre-existing Stage 4B/4C/4D suites (Platform P2's own integration suite exits cleanly with `--detectOpenHandles` and no `--forceExit`).
- **Final Security Verdict:** **READY FOR REVIEW** — Worker authorization for global invitation expiry is enforced strictly by PostgreSQL role identity (`ft360_worker`), not by forgeable custom GUCs.
