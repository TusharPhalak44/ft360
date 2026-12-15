# P3-02A Test Failure Diagnosis & Stabilization Analysis

## 1. Initial Test & Lint Failures Diagnosed

1. **Failure 1 (`task-10459`) — TypeScript Compilation Error in Integration Test:**
   - **Exact Error:**
     - `test/integration/platform-p3-02a-catalog-and-guards.int-spec.ts:110:7 - error TS2353: Object literal may only specify known properties, and 'sub' does not exist in type 'IssueAccessJwtInput'.`
     - `test/integration/platform-p3-02a-catalog-and-guards.int-spec.ts:117:19 - error TS2339: Property 'token' does not exist on type 'string'.`
   - **Classification:** TypeScript compilation error / incorrect test expectation.
   - **Fix:** Updated `issueAccessToken` to pass `{ userId, sessionId, activeTenantId, activeMembershipId, isPlatformSuperAdmin: false }` to `tokenService.signAccessToken(...)` and return the `string` directly.

2. **Failure 2 (`task-10479`) — NestJS Dependency Injection Error in Integration Test:**
   - **Exact Error:** `Nest can't resolve dependencies of the ModuleEntitlementGuard (Reflector, TenantTransactionManager, ?). Please make sure that the argument EntitlementEvaluationService at index [2] is available in the RootTestModule module.`
   - **Classification:** Missing module/provider registration in `RootTestModule`.
   - **Fix:** Imported `PlatformEntitlementsModule`, `AuthModule`, `FoundationDbModule`, and `TenantAuditModule` alongside `AppModule` in `Test.createTestingModule(...)` for `P302aTestProtectedController`.

3. **Failure 3 (`task-10491`) — PostgreSQL Schema Fixture Mismatch + Orphaned Cleanup Hang:**
   - **Exact Error:**
     - `error: column "code" of relation "roles" does not exist` (`roles` uses `slug` and `is_system_role`).
     - `error: relation "public.member_roles" does not exist` (table is `public.user_role_assignments`).
     - Because `afterAll` threw before reaching `app.close()` / `migratorPool.end()`, `--detectOpenHandles` hung on open pools/Redis connections.
   - **Classification:** Incorrect test fixture & teardown ordering.
   - **Fix:** Corrected `roles` (`slug`, `is_system_role`) and `user_role_assignments` in `platform-p3-02a-catalog-and-guards.int-spec.ts` and wrapped SQL cleanup in `try { ... } finally { await app?.close(); await migratorPool?.end(); }`.

4. **Failure 4 (`task-10519`) — PostgreSQL Parameter Type Deduction in Test Fixture:**
   - **Exact Error:** `error: inconsistent types deduced for parameter $3` (reusing `$3` for `display_name VARCHAR(120)` and `description TEXT`).
   - **Classification:** PostgreSQL parameter type mismatch in test fixture.
   - **Fix:** Split into separate parameters `$3, $4`.

5. **Failure 5 (`task-10525`) — PostgreSQL `chk_feature_catalog_key_format` Violation:**
   - **Exact Error:** `error: new row for relation "feature_catalog" violates check constraint "chk_feature_catalog_key_format"` (`^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$` allows exactly 2 dot-separated segments).
   - **Classification:** Test fixture key format mismatch (`hrms.employee.directory` had 3 segments).
   - **Fix:** Updated test fixture keys to `hrms.employee_directory` and `hrms.payroll_unentitled_test`.

6. **Failure 6 (`task-10533`, `task-10540`) — `auth_sessions` NOT NULL Constraints in Test Fixture:**
   - **Exact Error:** `null value in column "csrf_secret_hash"` and `null value in column "idle_expires_at" of relation "auth_sessions" violates not-null constraint`.
   - **Classification:** Incomplete `auth_sessions` test fixture.
   - **Fix:** Added SHA-256 `csrf_secret_hash` and `idle_expires_at = NOW() + INTERVAL '1 hour'`.

7. **Failure 7 (`task-10558`) — ESLint Architecture Boundary Violation (`no-restricted-imports`):**
   - **Exact Error:** `apps/api/src/platform/entitlements/platform-entitlements.module.ts: 2:1 error '../../modules/auth/auth.module' import is restricted from being used by a pattern. Shared platform infrastructure must not depend on business modules no-restricted-imports`.
   - **Classification:** Genuine module-boundary defect.
   - **Fix:** Moved `WorkspaceEntitlementsController` (which uses `TenantMembershipGuard` / `AuthModule`) out of `src/platform/entitlements/` into `src/modules/workspace-entitlements/` (`WorkspaceEntitlementsModule` importing `AuthModule` + `PlatformEntitlementsModule`), keeping `src/platform/entitlements/` free of `src/modules/*` imports.
