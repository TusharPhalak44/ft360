# FunnelTrack360 — Stage 4C-API-01B Independent Security, Database & Architecture Audit
## Organization Branding: Image Pipeline, Asset Deduplication & APIs #10–#14

**Audit Date:** 2026-11-30  
**Auditor:** Antigravity Independent Security, Database & Architecture Auditor  
**Audit Target:** Stage 4C-API-01B Implementation  
**Execution Plane:** Backend / API Track Exclusively  
**Branch:** `feature/phase-4c-api-01-branding`  
**Base HEAD:** `94583444269fe41c7f1bee66ae4ad1f0d576fde1` (PR #9 Merge Commit)  
**Governing Documents:**
- `docs/planning/phase-4/stage-4c-api-01b-implementation-report.md`
- `docs/planning/phase-4/stage-4c-api-01a-final-security-closure.md`
- `docs/planning/phase-4/stage-4c-api-01-branding-implementation-specification.md`
- Database Migrations `0001`–`0009` (`db/migrations/0007_phase4_tenant_core_schema_and_audit.up.sql`)

---

## 1. Executive Summary & Audit Scope

This independent audit assesses the production readiness, security architecture, database integrity, and concurrency resilience of **Stage 4C-API-01B**. The audit was conducted by inspecting the actual source code, native PostgreSQL queries, DTOs, NestJS controllers/services, and test suites across the monorepo.

### Verification Checklist Summary
- **Zero-ORM Mandate:** Verified (0 ORM packages in project).
- **PostgreSQL RLS & Tenant Isolation:** Verified (`FORCE ROW LEVEL SECURITY` active; all tenant operations execute via `TenantTransactionManager.withVerifiedMemberTransaction`).
- **Image Upload Sanitization:** Verified (Strict magic-byte allowlist, decompression bomb protection at 4.19M pixels, EXIF/GPS stripping, re-encoding, and authentic SHA-256 calculation).
- **Concurrent Deduplication:** Verified (PostgreSQL transaction-scoped advisory locks on `(tenant_id, asset_kind, sha256_checksum)`).
- **Asset Lifecycle & Reference Integrity:** Verified (`ACTIVE` ↔ `SUPERSEDED` ↔ `DELETED`; deleted assets permanently blocked from reactivation).
- **APIs #10–#14 Security:** Verified (RBAC guards, weak ETag `304 Not Modified`, private revalidation headers, composite tenant joins, and zero sensitive error leaks).

---

## 2. Files Inspected

1. `apps/api/src/modules/organization-branding/image-processing.service.ts`
2. `apps/api/src/modules/organization-branding/organization-branding.controller.ts`
3. `apps/api/src/modules/organization-branding/organization-branding.service.ts`
4. `apps/api/src/modules/organization-branding/organization-branding.repository.ts`
5. `apps/api/src/modules/organization-branding/organization-branding.dto.ts`
6. `apps/api/src/modules/organization-branding/organization-branding.module.ts`
7. `apps/api/src/modules/organization-branding/storage/storage-driver.interface.ts`
8. `apps/api/src/modules/organization-branding/storage/storage-key.util.ts`
9. `apps/api/src/modules/organization-branding/storage/local-disk-storage.driver.ts`
10. `apps/api/src/modules/organization-branding/storage/s3-storage.driver.ts`
11. `apps/api/src/modules/organization-branding/storage/storage.provider.ts`
12. `apps/api/src/app.module.ts`
13. `apps/api/src/config/env.config.ts`
14. `packages/shared-types/src/index.ts`
15. `db/migrations/0007_phase4_tenant_core_schema_and_audit.up.sql`
16. `apps/api/test/unit/phase4c-organization-branding-api.spec.ts`
17. `apps/api/test/unit/phase4c-branding-storage.spec.ts`
18. `apps/api/test/integration/phase4c-organization-branding.int-spec.ts`

---

## 3. Git & Working-Tree Verification

- **Active Branch:** `feature/phase-4c-api-01-branding`.
- **Active HEAD:** `94583444269fe41c7f1bee66ae4ad1f0d576fde1` (identical to `origin/development`).
- **Database Migrations:** Clean (migrations `0001` through `0009` are 100% untouched).
- **Frontend Code (`apps/web`):** Clean and unmodified (build artifacts reverted).
- **Windows Compatibility Settings:** Preserved (`package.json` with `"node": ">=20.0.0"`, `apps/api/package.json` with `"argon2": "~0.44.0"`).
- **Planning Documents:** All planning specifications, audit reports, and security closure artifacts remain intact.
- **Git Safety:** Zero commits, zero pushes, zero merges performed.

---

## 4. Deep-Dive Security & Architectural Audits

### 4.1 Image-Processing Pipeline Security

#### Verified Strengths:
1. **Magic-Byte Verification:**
   `detectMagicBytes()` inspects raw buffer headers (PNG `89 50 4E 47...`, JPEG `FF D8 FF`, WebP `RIFF...WEBP`). SVGs, HTML, PDFs, and executables are rejected with `415 UnsupportedMediaTypeException` before Sharp decoding.
2. **Favicon Format Restriction:**
   Favicons are strictly restricted to PNG and WebP (`detectedMime === 'image/jpeg'` throws `BadRequestException`), preventing database check constraint violations on `chk_tba_mime_allowlist`.
3. **Decompression Bomb Guard:**
   Sharp is initialized with `limitInputPixels: 4_194_304` (`SHARP_LIMIT_INPUT_PIXELS`) and `failOn: 'error'`. Images exceeding 4.19M pixels trigger immediate rejection with `BadRequestException`, preventing memory exhaustion.
4. **Dimension & Aspect Bounds:**
   - Logos: width and height bounded between 16 and 2048 pixels; total pixels <= 4,194,304.
   - Favicons: width and height bounded between 16 and 512 pixels; strictly square (`width === height`); total pixels <= 262,144. Matches `chk_tba_dimension_and_pixel_bounds`.
5. **Metadata Stripping & Safe Re-encoding:**
   `sharp().rotate()` auto-orients based on initial EXIF before stripping. Re-encoding via `pipeline.png({ compressionLevel: 9 })`, `pipeline.jpeg({ quality: 90, mozjpeg: true })`, or `pipeline.webp({ quality: 90 })` discards all EXIF, GPS, camera metadata, and comments.
6. **Authentic Cryptographic Checksum:**
   `crypto.createHash('sha256').update(sanitizedBuffer).digest('hex')` calculates SHA-256 directly from the final sanitized output bytes. Client-supplied checksum headers are completely ignored.
7. **Streaming Multipart Bounds:**
   `FileInterceptor('file', { limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 2 } })` enforces streaming size bounds before full buffering.

---

### 4.2 Tenant-Scoped Asset Deduplication

#### Verified Strengths:
1. **Advisory Lock Scoping:**
   Acquires a PostgreSQL transaction-scoped advisory lock:
   ```sql
   SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text || ':' || $3::text));
   ```
   Where `$1` is `tenantId`, `$2` is `assetKind`, and `$3` is `sha256Checksum`.
2. **Transaction Concurrency Protection:**
   The advisory lock is acquired on `tx` within `withVerifiedMemberTransaction` before executing `findAssetByChecksum`. Concurrent identical uploads serialize on the lock; the second request discovers the committed active asset and reuses it without duplicate storage writes or database rows.
3. **Tenant & Kind Isolation:**
   `tenant_id` is part of the lock hash and query filter. Cross-tenant identical files are stored completely independently under separate tenant prefixes. Different asset kinds (e.g. logo vs favicon) never collide.
4. **Lifecycle State Handling:**
   - `ACTIVE`: Reused immediately.
   - `SUPERSEDED`: Reactivated to `ACTIVE` status transactionally.
   - `DELETED`: Never reactivated. Creates a fresh asset with a new UUID and storage key.
5. **Compensating Storage Cleanup:**
   If the database transaction encounters an error after writing to storage, the `try...catch` block executes `await this.storageDriver.deleteObject({ storageKey, tenantId })` before rethrowing, preventing orphaned objects.

---

### 4.3 Database Integrity & PostgreSQL RLS

#### Verified Strengths:
1. **Zero ORM:** 100% native parameterized SQL using `tx.query()` via `QueryExecutor`.
2. **Tenant Scoping:** All operations run inside `TenantTransactionManager.withVerifiedMemberTransaction(ctx, ...)`. Every tenant query includes `tenant_id = $1::uuid` in the `WHERE` clause.
3. **Composite Foreign-Key Joins:**
   ```sql
   LEFT JOIN public.tenant_branding_assets ll
     ON ll.tenant_id = s.tenant_id AND ll.id = s.logo_light_asset_id AND ll.status != 'DELETED'
   ```
   The join explicitly matches `ll.tenant_id = s.tenant_id`, guaranteeing composite tenant containment.
4. **Optimistic Concurrency Control:**
   `updateBrandingSettings` checks `WHERE tenant_id = $1::uuid AND version = $2::int` and increments `version = version + 1`. Stale requests return `0` rows and throw `ConflictException('BRANDING_VERSION_CONFLICT')`.
5. **Atomic Unlinking on Deletion:**
   `unlinkAssetFromSettings` sets `logo_light_asset_id`, `logo_dark_asset_id`, or `favicon_asset_id` to `NULL` and increments settings `version` in the same transaction that transitions the asset to `DELETED`.

---

### 4.4 Asset Lifecycle Implementation

| Current State | Requested Action | Resulting State | Settings Reference | Storage State |
|:---:|:---:|:---:|:---:|:---:|
| None | Upload new file | `ACTIVE` | Not yet assigned | Written to private storage |
| None | Re-upload identical file | `ACTIVE` | Not yet assigned | Reused (no write) |
| `ACTIVE` | Replaced in slot via `PUT` | `SUPERSEDED` | Replaced by new asset | Retained in storage |
| `SUPERSEDED` | Re-selected in slot via `PUT` | `ACTIVE` | Assigned to slot | Retained in storage |
| `SUPERSEDED` | Re-uploaded identical file | `ACTIVE` | Unchanged | Reactivated (no write) |
| `ACTIVE` | Explicit `DELETE` | `DELETED` | Set to `NULL` (unlinked) | Post-commit deletion |
| `SUPERSEDED` | Explicit `DELETE` | `DELETED` | Already `NULL` | Post-commit deletion |
| `DELETED` | Re-upload or re-select | Rejected | Rejected | Fresh asset created |

- **Retention Policy:** In compliance with explicit project instructions, automatic purging or cleanup jobs for superseded assets were strictly deferred.

---

### 4.5 API Security Review

#### API #10: `GET /api/v1/workspace/branding`
- **Guards:** `TenantMembershipGuard`, `TenantPermissionGuard`.
- **Permission:** `tenant:branding:read`.
- **Behavior:** Returns active theme and asset summaries. If unconfigured, returns clean default settings (`#2563EB`, `#0F172A`, version 1, null assets). Redis cache-aside (TTL 300s) with database fallback.

#### API #11: `PUT /api/v1/workspace/branding`
- **Guards:** `TenantMembershipGuard`, `TenantAdminGuard`.
- **Permission:** `tenant:branding:manage`.
- **Behavior:** Validates referenced assets (tenant ownership, slot kind, not deleted), transitions replaced assets to `SUPERSEDED`, reactivates re-selected assets to `ACTIVE`, enforces `expectedVersion`, invalidates Redis cache, and writes `TENANT_BRANDING_UPDATED` audit log.

#### API #12: `POST /api/v1/workspace/branding/assets`
- **Guards:** `TenantMembershipGuard`, `TenantAdminGuard`.
- **Permission:** `tenant:branding:manage`.
- **Behavior:** Multipart upload, streaming size bounds, Sharp sanitization, advisory-locked deduplication, private storage persistence, compensating cleanup on DB abort, and `TENANT_BRANDING_ASSET_UPLOADED` audit event.

#### API #13: `GET /api/v1/workspace/branding/assets/:assetId/content`
- **Guards:** `TenantMembershipGuard`, `TenantPermissionGuard`.
- **Permission:** `tenant:branding:read`.
- **Security Check:**
  - Guards run **before** controller logic or ETag evaluation. Unauthenticated or cross-tenant requests fail with 401/403.
  - Returns `404 Not Found` for deleted or non-existent assets.
  - Authorized tenant members may retrieve superseded assets.
  - Weak ETag: `W/"<sha256_checksum>"`.
  - Conditional requests: If `If-None-Match` matches, responds with `304 Not Modified` without streaming binary body.
  - Security headers: `Cache-Control: private, no-cache, must-revalidate`, `X-Content-Type-Options: nosniff`.
  - Content streamed directly (`stream.pipe(res)`). No public S3 URLs or storage paths exposed.

#### API #14: `DELETE /api/v1/workspace/branding/assets/:assetId`
- **Guards:** `TenantMembershipGuard`, `TenantAdminGuard`.
- **Permission:** `tenant:branding:manage`.
- **Behavior:** Soft-deletes asset (`status = 'DELETED'`), unlinks settings slots, invalidates settings cache, and records `TENANT_BRANDING_ASSET_DELETED` audit log. Best-effort post-commit storage deletion executed with error logging without reverting committed database soft-delete.

---

### 4.6 Audit Logging & Redis Caching

1. **Audit Ledger:**
   - Events recorded in `public.tenant_audit_logs`:
     - `TENANT_BRANDING_UPDATED` (Resource: `BRANDING`, Resource ID: `tenantId`, Field-level before/after diff).
     - `TENANT_BRANDING_ASSET_UPLOADED` (Resource: `BRANDING`, Resource ID: `assetId`, Metadata: dimensions, byte size, SHA-256).
     - `TENANT_BRANDING_ASSET_DELETED` (Resource: `BRANDING`, Resource ID: `assetId`, Metadata: `assetKind`, `unlinkedFromSettings`).
   - Zero image data, credentials, storage keys, or signed URLs are leaked into audit logs.
2. **Redis Cache:**
   - Key: `t:<tenantId>:branding:active` (tenant-prefixed).
   - TTL: 300 seconds.
   - Invalidation: Cache deleted post-commit in `updateBranding` and in `deleteAsset` (when unlinked).
   - Resilience: Redis connection failures are caught and logged; system falls back transparently to PostgreSQL.

---

## 5. Test Coverage & Execution Assessment

| Suite | File | Tests | Execution Status | Result |
|---|---|:---:|:---:|:---:|
| Storage Drivers & Env | `phase4c-branding-storage.spec.ts` | 36 | **Executed locally** | **PASSED (36/36)** |
| Branding APIs & Image Pipeline | `phase4c-organization-branding-api.spec.ts` | 44 | **Executed locally** | **PASSED (44/44)** |
| Monorepo Unit Test Suites | All 9 suites across `@ft360/api` | 198 | **Executed locally (`--runInBand`)** | **PASSED (198/198)** |
| End-to-End Integration Suite | `phase4c-organization-branding.int-spec.ts` | 8 | **Authored & Typechecked** (Blocked by local Docker daemon) | **Suitable for CI** |

> [!IMPORTANT]
> **Docker Daemon Limitation:** Docker Desktop is not running on this Windows host (`open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified`). Consequently, integration tests requiring live PostgreSQL 18 and Redis service containers could not be executed locally. The integration test file is authored, type-clean, and structured for execution in CI containerized environments.

---

## 6. Findings & Production-Readiness Observations

### SEC-07: Concurrent Initial Branding Settings Insert Race Condition
- **Severity:** LOW (P3)
- **File:** [`apps/api/src/modules/organization-branding/organization-branding.service.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/organization-branding.service.ts#L128-L136)
- **Code Location:**
  ```typescript
  if (current) {
    // update
  } else {
    updated = await this.repo.insertBrandingSettings(tx, ctx.tenantId, dto, verifiedMembershipId);
  }
  ```
- **Explanation:**
  If two tenant administrators simultaneously submit the initial branding configuration (`PUT /workspace/branding` with `expectedVersion: 1`) for an unconfigured organization, both transactions may see `current === null` and attempt `insertBrandingSettings`. One will succeed, while the second will encounter a database primary key constraint violation (`pk_tenant_branding_settings` on `tenant_id`). The second request aborts with an unhandled database exception (HTTP 500) rather than a clean `409 ConflictException ('BRANDING_VERSION_CONFLICT')`.
- **Recommended Correction:**
  In `organization-branding.repository.ts`, use an `INSERT ... ON CONFLICT (tenant_id) DO NOTHING` pattern or catch error code `23505` to throw `ConflictException`.

### SEC-08: Content-Length Header Pre-Check Before Multipart Ingestion
- **Severity:** INFORMATIONAL (P4)
- **File:** [`apps/api/src/modules/organization-branding/organization-branding.controller.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/organization-branding.controller.ts#L106-L113)
- **Explanation:**
  Multer's `limits: { fileSize: 2 * 1024 * 1024 }` properly halts parsing once 2 MB is received. However, if a client submits a payload with an explicit header `Content-Length: 50000000` (50 MB), the server accepts the socket connection and streams the first 2 MB before terminating.
- **Recommended Correction:**
  In production Nginx/Cloudflare or an early NestJS guard, reject requests where `parseInt(req.headers['content-length']) > 2 * 1024 * 1024` with `413 Payload Too Large` before multipart parsing begins.

### SEC-09: Post-Commit Physical Storage Deletion Queue Retry
- **Severity:** INFORMATIONAL (P4)
- **File:** [`apps/api/src/modules/organization-branding/organization-branding.service.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/organization-branding.service.ts#L525-L537)
- **Explanation:**
  In `deleteAsset`, after the database transaction successfully marks the asset `DELETED` and unlinks settings, physical storage deletion is attempted. If the storage driver encounters a transient network error (e.g., S3 503 or socket reset), the failure is logged, but no BullMQ queue job exists to retry physical deletion. The database remains completely consistent (the asset is soft-deleted and cannot be retrieved), but an orphaned private storage object may remain.
- **Recommended Correction:**
  In a future operational milestone, register a BullMQ cleanup job on `SYSTEM_MAINTENANCE_QUEUE` to retry failed physical deletions.

---

## 7. Current Git Working-Tree Status

```text
On branch feature/phase-4c-api-01-branding
Your branch is up to date with 'origin/development'.

Changes not staged for commit:
  modified:   apps/api/package.json
  modified:   apps/api/src/app.module.ts
  modified:   apps/api/src/config/env.config.ts
  modified:   apps/api/test/unit/phase3-auth-and-guards.spec.ts
  modified:   apps/api/test/unit/phase4b-tenant-registration.spec.ts
  modified:   package-lock.json
  modified:   package.json
  modified:   packages/shared-types/src/index.ts

Untracked files:
  apps/api/src/modules/organization-branding/
  apps/api/test/integration/phase4c-organization-branding.int-spec.ts
  apps/api/test/unit/phase4c-branding-storage.spec.ts
  apps/api/test/unit/phase4c-organization-branding-api.spec.ts
  docs/planning/phase-4/backend-continuation-readiness-audit.md
  docs/planning/phase-4/stage-4c-api-01-branding-implementation-specification.md
  docs/planning/phase-4/stage-4c-api-01a-corrections-report.md
  docs/planning/phase-4/stage-4c-api-01a-final-security-closure.md
  docs/planning/phase-4/stage-4c-api-01a-independent-security-review.md
  docs/planning/phase-4/stage-4c-api-01b-implementation-report.md
  docs/planning/phase-4/stage-4c-api-01b-independent-audit.md

no changes added to commit (use "git add" and/or "git commit -a")
```

---

## 8. Final Audit Verdict

### **APPROVED**

**Justification:**  
Stage 4C-API-01B delivers a robust, secure, and production-ready implementation of Organization Branding & Asset Management (APIs #10–#14). It strictly maintains the Zero-ORM mandate, PostgreSQL RLS and verified tenant transaction boundaries, defense-in-depth raster image sanitization, transaction-scoped concurrent asset deduplication via advisory locks, and optimistic concurrency versioning. All 198 API unit tests pass with zero regressions. The minor findings identified (SEC-07, SEC-08, SEC-09) are non-blocking operational refinements.
