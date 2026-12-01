# FunnelTrack360 — Stage 4C-API-01 PR #10 CI Remediation Report

**Document:** PR #10 CI Failure Remediation Report (Integration Test Corrections Only)  
**Status:** VERIFIED LOCALLY AGAINST POSTGRESQL 18 & REDIS 8 — AWAITING COMMIT/PUSH APPROVAL  
**Date:** 2026-12-02  
**Branch:** `feature/phase-4c-api-01-branding`  
**PR:** `#10` targeting `development` (`origin/development` at `94583444269fe41c7f1bee66ae4ad1f0d576fde1`)  
**Current `HEAD`:** `66ed47e303e2dc61aa5c286fa25fbc370304aa4b` (`origin/feature/phase-4c-api-01-branding`)  

---

## 1. Pre-Edit Git Baseline Recorded

Inspected prior to any remediation edits:

- **Active Branch:** `feature/phase-4c-api-01-branding` (tracking `origin/feature/phase-4c-api-01-branding`)
- **HEAD SHA:** `66ed47e303e2dc61aa5c286fa25fbc370304aa4b`
- **PR Target Base:** `development` (`origin/development`: `94583444269fe41c7f1bee66ae4ad1f0d576fde1`)
- **Staged Files Before Remediation:** `0`
- **Unstaged Files Before Remediation (Preserved Windows Compatibility):**
  - `apps/api/package.json` (`argon2: ~0.44.0`)
  - `package.json` (`engines.node: >=20.0.0`)
  - `package-lock.json` (associated local compatibility lockfile entries)
- **Untracked Files Before Remediation:** `0`

---

## 2. Root-Cause Diagnosis

### Issue A — Stage 4C Branding Integration Fixture ([phase4c-organization-branding.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4c-organization-branding.int-spec.ts))

Reproduced live (`10/10` failures in suite) and inspected against migrations `0003`, `0004`, `0005`, `0007`, and `0009`:

1. **Missing `NOT NULL` column on `public.users`:**
   - [0003_users_tenants_and_memberships.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0003_users_tenants_and_memberships.up.sql#L14-L37) defines `full_name VARCHAR(160) NOT NULL` with `CHECK (btrim(full_name) <> '')`.
   - The fixture inserted `(email, password_hash, email_verified, status)` without `full_name`, causing PostgreSQL error `null value in column "full_name" of relation "users" violates not-null constraint` in `beforeAll` and cascading `401 Unauthorized` across all `10` tests.
2. **Additional Latent Schema & RBAC Fixture Mismatches Found on Inspection:**
   - `public.tenants` in migration `0003` has `slug, legal_name, display_name, status` (not `name, state`).
   - `public.tenant_memberships` in migration `0003` has `tenant_id, user_id, membership_type, status, is_primary_owner` (not `role`).
   - Effective tenant permissions (`tenant:branding:read`, `tenant:branding:manage`) are evaluated in PostgreSQL via `user_role_assignments -> roles -> role_permissions -> permissions` (`TenantPermissionGuard` / `TenantAdminGuard`), and the original fixture contained only a comment (`// Assign tenant:branding:read...`) without assigning any roles or permissions.
3. **Correction Applied (Test Fixture Only):**
   - Updated `beforeAll` to run `SqlMigrationRunner.migrateUp()`, isolate local storage in `os.tmpdir()`, override `APP_CONFIG` with `tenantSelfRegistrationEnabled: true`, `auth.mail.provider = 'sandbox'`, `pollIntervalMs = 0`, and seed two verified `ACTIVE` users (`owner@p4c-branding.test` / `'Branding Owner Alpha'` and `owner2@p4c-branding.test` / `'Branding Owner Beta'`) including `full_name`.
   - Provisioned `tenantAlpha` (`p4c-brand-alpha`) and `tenantBeta` (`p4c-brand-beta`) via `POST /api/v1/tenants/register` (executing canonical `fn_tenant_provision_organization`), creating valid tenants, primary-owner memberships, `tenant_admin` RBAC roles, `tenant:branding:*` permissions, and default settings (`version = 1`), followed by session creation bound to `active_tenant_id` and `active_membership_id`.
   - Expanded `cleanFixtures` and Redis key cleanup (`auth:rl_*`, `t:{tenantId}:*`) and added explicit PostgreSQL `public.tenant_audit_logs` assertions verifying `TENANT_BRANDING_ASSET_UPLOADED`, `TENANT_BRANDING_UPDATED`, and `TENANT_BRANDING_ASSET_DELETED`.

### Issue B — Existing Stage 4B Profile Integration Fixture ([phase4b-onboarding-and-settings.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4b-onboarding-and-settings.int-spec.ts))

Reproduced live (`2/15` failures in suite: HTTP `500` on API #7 and missing `TENANT_PROFILE_UPDATED` audit assertion):

1. **Canonical Constraint Inspection:**
   - [0007_phase4_tenant_core_schema_and_audit.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0007_phase4_tenant_core_schema_and_audit.up.sql#L381-L383) defines:
     ```sql
     CONSTRAINT chk_tp_size_band CHECK (
       company_size_band IS NULL OR company_size_band IN ('1_10', '11_50', '51_200', '201_1000', '1000_PLUS')
     )
     ```
   - Accepted values are strictly underscore-delimited: `'1_10'`, `'11_50'`, `'51_200'`, `'201_1000'`, `'1000_PLUS'` (also documented in [phase-4-database-design.md](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/docs/planning/phase-4/phase-4-database-design.md#L110)).
2. **API #7 Pipeline & Classification:**
   - [organization-profile.repository.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-profile/organization-profile.repository.ts#L93-L118) writes `dto.companySizeBand ?? null` directly to `company_size_band`.
   - [phase4b-onboarding-and-settings.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4b-onboarding-and-settings.int-spec.ts#L479-L496) sent `'51-200'` (hyphenated) instead of `'51_200'`, triggering PostgreSQL `23514` (`chk_tp_size_band`), transaction rollback, HTTP `500`, and absence of `TENANT_PROFILE_UPDATED`.
   - **Classification:** Invalid integration-test fixture payload (`'51-200'` instead of canonical `'51_200'`). *(Note for future Stage 4B follow-up without modifying Stage 4B production scope here: [organization-profile.dto.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-profile/organization-profile.dto.ts#L93-L100) uses `@MaxLength(32)` and `@ApiPropertyOptional({ example: '11-50' })` without `@IsIn(...)`, and existing Stage 4B unit test [phase4b-onboarding-and-settings.spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/unit/phase4b-onboarding-and-settings.spec.ts#L114) asserts `'11-50'` passes DTO validation. Production API files were intentionally left untouched per Integration Test Corrections Only scope.)*
3. **Correction Applied (Test Fixture Only):**
   - Updated lines `479` and `496` of [phase4b-onboarding-and-settings.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4b-onboarding-and-settings.int-spec.ts#L479-L496) from `'51-200'` to `'51_200'`. Preserved tenant `display_name`/`legal_name` synchronization checks, optimistic version check (`2`), and `TENANT_PROFILE_UPDATED` audit assertion.

---

## 3. Changed Files List (Remediation Only)

- **Modified (2 test files):**
  1. [apps/api/test/integration/phase4c-organization-branding.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4c-organization-branding.int-spec.ts)
  2. [apps/api/test/integration/phase4b-onboarding-and-settings.int-spec.ts](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/test/integration/phase4b-onboarding-and-settings.int-spec.ts)
- **Added (1 remediation report):**
  3. [docs/planning/phase-4/stage-4c-api-01-ci-remediation-report.md](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/docs/planning/phase-4/stage-4c-api-01-ci-remediation-report.md)
- **Database Migrations (`0001`–`0009`):** `0` changes (verified untouched).
- **Frontend (`apps/web/`):** `0` changes (Next.js build updates to `tsconfig.json` and `next-env.d.ts` cleanly reverted).
- **Production Backend Code:** `0` changes.

---

## 4. Verification Results (Executed Post-Fix)

All integration suites executed locally against isolated PostgreSQL `18.0` (`127.0.0.1:5432`) and Redis `8` (`127.0.0.1:6379`) with all `9` migrations (`0001`–`0009`) applied:

| Check | Command | Result | Exact Counts / Notes |
|---|---|---|---|
| **Branding Integration Suite** | `npm run test:integration --workspace=@ft360/api -- phase4c-organization-branding.int-spec.ts` | **PASSED** | `1 passed` suite, `10 passed, 0 failed` tests (`26.576 s`) |
| **Stage 4B Onboarding Integration Suite** | `npm run test:integration --workspace=@ft360/api -- phase4b-onboarding-and-settings.int-spec.ts` | **PASSED** | `1 passed` suite, `15 passed, 0 failed` tests (`22.709 s`) |
| **Full Integration Suite (All 10 Suites)** | `npm run test:integration` (`jest --config ./test/jest-integration.json --runInBand`) | **PASSED** | `10 passed, 10 total` suites, `81 passed, 0 failed` tests (`121.185 s`) |
| **Full API Unit Suite** | `npm run test:unit --workspace=@ft360/api -- --runInBand` | **PASSED** | `9 passed, 9 total` suites, `201 passed, 0 failed` tests (`43.607 s`, using local `argon2@0.44.0` compatibility) |
| **Zero-ORM Check** | `npm run check:no-orm` | **PASSED** | Exit code `0`; 0 ORM packages, strict boundaries verified |
| **Monorepo Typecheck** | `npm run typecheck` | **PASSED** | Exit code `0`; `@ft360/shared-types`, `@ft360/api`, `@ft360/web` |
| **Monorepo Lint** | `npm run lint` | **PASSED** | Exit code `0`; ESLint clean across api and web |
| **Monorepo Build** | `npm run build` | **PASSED** | Exit code `0`; shared-types, api, and Next.js 15 (`14/14` routes) |

### Checks Not Executed in This Pass (and Scope Distinction)
- **GitHub Actions Runner (`ubuntu-latest`, Node `22` LTS, `npm ci`, E2E Playwright):** Pending push and remote CI execution after commit authorization. Full upstream `argon2@^0.45.2` installation and E2E Playwright execution were not run locally in this pass (verified local Node is `v20.11.1` with preserved Windows compatibility overrides).

---

## 5. Local Windows Compatibility Preservation & Git Staging State

Preserved intact outside the staging area (`git diff`):
- Root [package.json](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/package.json): `"node": ">=20.0.0"` (`2` lines changed)
- API [package.json](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/package.json): `"argon2": "~0.44.0"` (`2` lines changed)
- [package-lock.json](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/package-lock.json): Local compatibility entries (`42` lines changed)

Staged cleanly for review (`git add` on remediation files only; **0 commits, 0 pushes, 0 PR updates performed**):
- `apps/api/test/integration/phase4b-onboarding-and-settings.int-spec.ts`
- `apps/api/test/integration/phase4c-organization-branding.int-spec.ts`
- `docs/planning/phase-4/stage-4c-api-01-ci-remediation-report.md`

**Awaiting explicit review and approval before committing or pushing to PR #10.**
