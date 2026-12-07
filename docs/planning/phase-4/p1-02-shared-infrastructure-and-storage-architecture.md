# FunnelTrack360 — P1-02: Shared Storage & Core Helper Decoupling Architecture

**Date:** 2026-12-07
**Branch:** `feature/phase-4d-p1-02-core-helper-decoupling` (from `origin/development` @ `f52b948e11a96c3bbb25e7392d6f23a68d6a74a5`)
**Status:** Phase A Audit Complete -> Phase B Target Design

---

## 1. Phase A — Repository & Dependency Audit Findings

A recursive static import audit of `apps/api/src/**/*.ts` identified the following module structure and coupling issues:

### Existing Shared Infrastructure
- **Global NestJS Modules (`@Global()`):** `AppConfigModule` (`src/config/`), `DatabaseModule` (`src/database/`), `CacheModule` (`src/cache/`), and `AuthModule` (`src/modules/auth/`).
- **Platform/Common Services:** `TenantTransactionManager`, `DatabasePoolService`, `RedisService`, `QueueFoundationModule` (`src/jobs/`), `TenantAuditModule` (`src/modules/tenant-audit/`), `FoundationDbModule` (`src/modules/foundation-db/`), and `src/common/` guards/utilities.

### Identified Coupling & Boundary Violations

| Finding ID | Current Location / Import | Violation Type | Resolution in P1-02 |
|---|---|---|---|
| **P1-02-F1** | `modules/organization-branding/storage/*` & `STORAGE_DRIVER` exported by `OrganizationBrandingModule` | Shared object-storage drivers (`LocalDiskStorageDriver`, `S3StorageDriver`, `storageDriverProvider`) trapped inside a business module; `storage-key.util.ts` hardcodes `/branding/` | Extract generic storage drivers, provider, key-containment validator, and `PlatformStorageService` into `src/platform/storage/` (`PlatformStorageModule`); keep branding-specific `chk_tba_storage_prefix` rules in `organization-branding` |
| **P1-02-F2** | `modules/tenant-audit/tenant-audit.service.ts` imports `isForbiddenAuditSecretKey` from `../auth/auth-audit.service` | Cross-module helper import from `auth` business module | Extract `isForbiddenAuditSecretKey` into `src/common/audit-secret-key.util.ts` (re-export in `auth-audit.service.ts` for compatibility) |
| **P1-02-F3** | `modules/organization-profile/organization-profile.dto.ts` imports `VALID_INDUSTRIES`, `VALID_ORGANIZATION_TYPES` from `../tenant-registration/tenant-registration.dto` | Cross-module DTO constant coupling | Promote `VALID_INDUSTRIES` and `VALID_ORGANIZATION_TYPES` to `@ft360/shared-types` |
| **P1-02-F4** | `common/` guards (`JwtAuthGuard`, `TenantAdminGuard`, `TenantPermissionGuard`, `PlatformSuperAdminGuard`) import `modules/auth/*` and `modules/foundation-db/rbac.repository` | `common/` -> `modules/` upward dependency (supported today via `@Global()` `AuthModule`) | Documented as `P2-01` (port extraction when removing `@Global()` from `AuthModule`; out of P1-02 scope to avoid breaking Phase 1–4A auth/guard contracts) |
| **P1-02-F5** | `workspace-boundary.controller.ts` & `platform-boundary.controller.ts` raw SQL | Controller SQL (already resolved in Stage 4D-01 `8889b677`, pending merge to `development`) | Not duplicated in P1-02 since 4D-01 owns boundary controller extraction |

### Dependency Map (Target P1-02 Boundaries)
- **Allowed:** `modules/*` -> `src/platform/*`, `src/common/*`, `src/database/*`, `src/cache/*`, `src/config/*`, `@ft360/shared-types`.
- **Forbidden:** `src/platform/*` -> `src/modules/*`; `modules/<domain-a>` -> `modules/<domain-b>/{repository,dto,internal-helper}`.
- **Circular Dependencies:** `0` circular NestJS module dependencies detected.

---

## 2. Phase B — Shared Storage & Platform Infrastructure Design

### `apps/api/src/platform/storage/`
1. **`storage-driver.interface.ts`:** Provider-independent `StorageDriver` interface + `STORAGE_DRIVER` injection token (`putObject`, `getObject`, `deleteObject`, `objectExists`).
2. **`storage-key.util.ts`:**
   - `generateTenantStorageKey(tenantId, namespace, fileName)` -> `tenants/<tenant_id>/<namespace>/<file_name>`
   - `validateTenantStorageKey(storageKey, tenantId, expectedNamespace?)` -> rejects `..`, `\`, `\0`, non-UUID tenant prefixes, cross-tenant keys, and invalid characters.
3. **`local-disk-storage.driver.ts` & `s3-storage.driver.ts`:** Delegate key validation to `validateTenantStorageKey`; enforce canonical path containment (`LocalDiskStorageDriver`) and `AES256` server-side encryption (`S3StorageDriver`).
4. **`storage.provider.ts`:** `storageDriverProvider` reading `APP_CONFIG.storage`.
5. **`platform-storage.service.ts`:** Reusable platform capability wrapping `STORAGE_DRIVER` with:
   - Active `VerifiedTenantContext` enforcement (`tenantId`, `actorUserId`, `correlationId`).
   - Configurable `StorageUploadPolicy` (allowed MIME types, `maxBytes`, `namespace`).
   - SHA-256 checksum calculation, tenant-scoped key validation on `put`/`get`/`delete`/`exists`, and zero raw credential/URL exposure.
6. **`platform-storage.module.ts`:** Non-global `PlatformStorageModule` exporting `STORAGE_DRIVER` and `PlatformStorageService`.

### Compatibility Preservation
- `OrganizationBrandingModule` imports `PlatformStorageModule` instead of owning `storageDriverProvider`, and `organization-branding/storage/` retains branding-specific `chk_tba_storage_prefix` validation plus thin re-exports of the promoted platform storage primitives so all existing Stage 4C tests and contracts remain 100% compatible.
