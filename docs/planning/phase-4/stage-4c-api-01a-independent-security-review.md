# FunnelTrack360 — Stage 4C-API-01A Independent Security & Architecture Review
## Organization Branding — Contracts & Storage Foundation

**Audit Date:** 2026-11-30  
**Auditor:** Antigravity Independent Security Reviewer  
**Audit Scope:** Stage 4C-API-01A Implementation Artifacts  
**Authoritative Baselines:** PostgreSQL Migrations `0001`–`0009`, `docs/planning/phase-4/stage-4c-api-01-branding-implementation-specification.md`  
**Execution Plane:** Backend / API Storage & Contract Foundation  
**Branch:** `feature/phase-4c-api-01-branding`  
**HEAD SHA:** `94583444269fe41c7f1bee66ae4ad1f0d576fde1` (PR #9 Merge Commit)  

---

## 1. Files Inspected

1. `apps/api/src/modules/organization-branding/organization-branding.dto.ts`
2. `apps/api/src/modules/organization-branding/storage/storage-driver.interface.ts`
3. `apps/api/src/modules/organization-branding/storage/storage-key.util.ts`
4. `apps/api/src/modules/organization-branding/storage/local-disk-storage.driver.ts`
5. `apps/api/src/modules/organization-branding/storage/s3-storage.driver.ts`
6. `apps/api/src/modules/organization-branding/storage/storage.provider.ts`
7. `apps/api/src/modules/organization-branding/storage/index.ts`
8. `apps/api/src/config/env.config.ts`
9. `packages/shared-types/src/index.ts`
10. `apps/api/test/unit/phase4c-branding-storage.spec.ts`
11. `apps/api/package.json`
12. `package.json`
13. `package-lock.json`

---

## 2. Confirmed Strengths

1. **Zero-ORM Mandate Maintained:**
   - 0 ORM libraries exist in the project (verified by `npm run check:no-orm`).
   - The storage layer and contracts strictly decouple object storage mechanics from database transactions.

2. **Strict Multi-Tenant Object Storage Prefixing:**
   - Database constraint `chk_tba_storage_prefix` requires keys to strictly match `tenants/<tenant_id>/branding/%` and forbid `..`.
   - `storage-key.util.ts` implements this constraint at runtime with regex `^tenants\/([0-9a-fA-F-]{36})\/branding\/(logo_light|logo_dark|favicon)_([0-9a-fA-F-]{36})\.(png|jpeg|jpg|webp)$`.
   - Rejects null bytes, backslashes, path traversal sequences, and cross-tenant substitution.

3. **Untrusted Filename Isolation:**
   - Client-provided filenames (`originalFilename`) are completely excluded from object keys.
   - Object keys are derived solely from tenant UUID, fixed asset kind prefix, and generated asset UUID (`<kind>_<uuid>.<ext>`), preventing filesystem naming attacks.

4. **Private Storage by Default:**
   - `LocalDiskStorageDriver` stores objects outside any publicly hosted web directory.
   - `S3StorageDriver` does not set public read ACLs and enforces server-side encryption via `ServerSideEncryption: 'AES256'` on every `PutObjectCommand`.

5. **Atomic Local Filesystem Writes:**
   - `LocalDiskStorageDriver.putObject()` writes to a tenant-isolated temporary file (`<target>.tmp.<uuid>`) before executing atomic `fs.promises.rename()`.
   - Cleans up orphaned temporary files on write/rename failure.

6. **Strong Concurrency & Type Contracts:**
   - `UpdateTenantBrandingDto` enforces positive integer `expectedVersion >= 1` for optimistic concurrency.
   - Strict `#RRGGBB` 6-character hex regex validation prevents CSS injection and styling corruption.
   - DTOs sanitize whitespace, convert empty strings to `null`, and enforce valid UUIDs and URLs.

---

## 3. Critical Security Findings

*No Critical (P0) security vulnerabilities were identified in the Stage 4C-API-01A foundation.*

---

## 4. High-Priority Findings

### SEC-01: Silent Fallback to Local Storage in Production When Storage Config is Omitted
- **File:** [`apps/api/src/config/env.config.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/config/env.config.ts#L353-L364)
- **Code Location:**
  ```typescript
  if (nodeEnv === 'production' && rawStorageDriverInput === 'local') {
    throw new Error(
      'Security violation: STORAGE_DRIVER="local" is forbidden in production. S3 storage is mandatory in production.',
    );
  }

  const isS3Configured = Boolean(env.AWS_S3_BUCKET?.trim() || env.AWS_REGION?.trim());
  const rawStorageDriver: StorageDriverKind =
    rawStorageDriverInput === 's3' || (rawStorageDriverInput !== 'local' && isS3Configured)
      ? 's3'
      : 'local';
  ```
- **Explanation:**
  If the application starts in production (`NODE_ENV=production`) without `STORAGE_DRIVER` explicitly defined in the environment, and `isS3Configured` is `false`, `rawStorageDriverInput` is `undefined`. Because `rawStorageDriverInput !== 'local'`, line 353 does not throw. Line 360 then evaluates `rawStorageDriver` to `'local'`.
  This violates the architectural requirement: *"Production: S3 storage is mandatory in production; no silent fallback to local storage."*
- **Severity:** High (P1)
- **Recommended Correction:**
  In `env.config.ts`, enforce that when `nodeEnv === 'production'`, `rawStorageDriver` must be `'s3'`. If `rawStorageDriverInput === undefined`, default to `'s3'` in production and require `AWS_S3_BUCKET` and `AWS_REGION`. For unit tests of other modules running under `NODE_ENV=production`, ensure test harnesses provide mock S3 environment variables or support explicit testing bypass.

---

## 5. Medium / Low-Priority Findings

### SEC-02: Local Storage Path Containment Relies on String Prefix Without Symlink Resolution (`fs.realpath`)
- **File:** [`apps/api/src/modules/organization-branding/storage/local-disk-storage.driver.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/storage/local-disk-storage.driver.ts#L23-L35)
- **Code Location:**
  ```typescript
  private resolveSafePath(storageKey: string, tenantId: string): string {
    validateStorageKey(storageKey, tenantId);

    const resolved = path.resolve(this.storageRoot, storageKey);
    const expectedPrefix = this.storageRoot + path.sep;

    if (!resolved.startsWith(expectedPrefix)) {
      throw new Error(
        `Security violation: storage path "${resolved}" escapes root directory "${this.storageRoot}".`,
      );
    }

    return resolved;
  }
  ```
- **Explanation:**
  `path.resolve()` performs lexical path canonicalization, but does not resolve symbolic links on the filesystem. If an attacker or compromised process creates a symbolic link inside `storageRoot/tenants`, lexical prefix checking will pass while the underlying filesystem write/read resolves outside the storage root.
- **Severity:** Medium (P2)
- **Recommended Correction:**
  For defense-in-depth, when operating on existing files or directories, verify the canonical path using `fs.promises.realpath()` or ensure directories created by the driver reject symlinks (`fs.lstat` checks).

### SEC-03: Temporary Files Written Without Explicit File Mode (umask Exposure)
- **File:** [`apps/api/src/modules/organization-branding/storage/local-disk-storage.driver.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/storage/local-disk-storage.driver.ts#L50)
- **Code Location:**
  ```typescript
  await fs.promises.writeFile(tmpPath, params.buffer);
  ```
- **Explanation:**
  `fs.promises.writeFile` without explicit `mode` defaults to `0o666 & ~umask`. In shared or multi-user server environments, private branding assets may be created with world-readable or group-readable permissions before rename.
- **Severity:** Low (P3)
- **Recommended Correction:**
  Explicitly specify restrictive file permissions: `await fs.promises.writeFile(tmpPath, params.buffer, { mode: 0o600 });`.

### SEC-04: S3 ETag Treated as SHA-256 Checksum in Response Stream Metadata
- **File:** [`apps/api/src/modules/organization-branding/storage/s3-storage.driver.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/storage/s3-storage.driver.ts#L65-L72)
- **Code Location:**
  ```typescript
  const cleanEtag = response.ETag ? response.ETag.replace(/"/g, '') : undefined;

  return {
    stream,
    contentLength: response.ContentLength ?? 0,
    mimeType: response.ContentType ?? 'application/octet-stream',
    sha256Checksum: cleanEtag,
  };
  ```
- **Explanation:**
  In AWS S3, the `ETag` header is typically an MD5 hash (for standard PUT operations) or `<md5>-<part_count>` (for multipart uploads), **not** a SHA-256 hex checksum. Labeling `cleanEtag` as `sha256Checksum` in `StorageObjectStream` will cause checksum validation mismatches if consumers compare it against the database column `tenant_branding_assets.sha256_checksum`.
- **Severity:** Medium (P2)
- **Recommended Correction:**
  Rename the field in `StorageObjectStream` to `etag?: string` or pass the authoritative SHA-256 via S3 object metadata (`x-amz-meta-sha256`) during `PutObjectCommand` and retrieve it from `response.Metadata['sha256']`.

### SEC-05: Raw S3 Client Exceptions Propagate Without Domain Error Mapping
- **File:** [`apps/api/src/modules/organization-branding/storage/s3-storage.driver.ts`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/src/modules/organization-branding/storage/s3-storage.driver.ts#L41,L82,L94)
- **Code Location:**
  In `putObject`, `deleteObject`, and non-404 `getObject` errors, exceptions from `@aws-sdk/client-s3` are thrown directly: `throw err;`.
- **Explanation:**
  Raw AWS SDK errors include internal AWS metadata (`$metadata`, `requestId`, `extendedRequestId`, bucket details). If an S3 failure occurs during request execution and is not caught by an explicit NestJS exception filter, internal AWS architecture details could leak in API error responses.
- **Severity:** Low (P3)
- **Recommended Correction:**
  Wrap AWS SDK errors in a custom `StorageOperationException` that encapsulates the underlying failure while sanitizing caller-facing error messages.

### SEC-06: Redundant and Deprecated `@types/sharp` in `package.json`
- **File:** [`apps/api/package.json`](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/api/package.json#L47)
- **Code Location:**
  `"@types/sharp": "^0.31.1"`
- **Explanation:**
  `sharp` has bundled its own TypeScript definitions since v0.32.0. The workspace installed `"sharp": "^0.35.5"`. The separate `@types/sharp` package is outdated (v0.31.1) and redundant, creating risk of type definition drift or compiler conflicts.
- **Severity:** Low (P3)
- **Recommended Correction:**
  Remove `@types/sharp` from `apps/api/package.json` devDependencies.

---

## 6. Missing Tests & Recommended Additions

While the current 30 unit tests provide strong baseline coverage, the following security and resilience test cases should be added in Stage 4C:

1. **Temporary File Cleanup on PutObject Failure:**
   - Verify that if `fs.promises.rename` throws an error (e.g. `EPERM` or disk full), `LocalDiskStorageDriver` deletes the `.tmp.<uuid>` file and does not leave orphaned files in the directory.
2. **Symlink Escape Test:**
   - Verify that attempting to read or write through a symlink pointing outside `storageRoot` is detected and blocked.
3. **Uppercase / Mixed-Case Extension Handling in `validateStorageKey`:**
   - Test key validation when extensions have irregular casing (e.g., `.PNG`, `.WebP`).
4. **S3 Non-404 Exception Propagation:**
   - Test that S3 errors such as `AccessDenied` or `SlowDown` are handled appropriately rather than masked as `null`.
5. **Stream Abort & Cancellation:**
   - Verify stream behavior when the HTTP client disconnects prematurely during streaming.

---

## 7. Dependency Audit Summary

| Package | Workspace | Installed Version | Advisory / Vulnerability Status | Recommendation |
|---|---|---|:---:|---|
| `sharp` | `@ft360/api` | `^0.35.5` | Clean (0 vulnerabilities) | Retain |
| `@aws-sdk/client-s3` | `@ft360/api` | `^3.1179.0` | Clean (0 vulnerabilities) | Retain |
| `@types/multer` | `@ft360/api` | `^2.3.0` | Clean | Retain for Stage 01B multipart controllers |
| `@types/sharp` | `@ft360/api` | `^0.31.1` | Outdated / Redundant | Remove (bundled in `sharp >=0.32`) |

*Zero ORM boundaries verified: No Prisma, TypeORM, Drizzle, Sequelize, or Knex packages exist in dependencies or devDependencies.*

---

## 8. Bucket-Level AWS Security Requirements (Infrastructure Plane)

The following S3 controls cannot be enforced by application code and must be configured at the AWS infrastructure/Terraform plane:

1. **S3 Block Public Access:** All 4 settings (`BlockPublicAcls`, `IgnorePublicAcls`, `BlockPublicPolicy`, `RestrictPublicBuckets`) must be set to `TRUE`.
2. **Bucket Policy TLS Enforcement:** Deny any S3 action where `aws:SecureTransport` is `false`.
3. **IAM Least Privilege:** Application IAM role must only have `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, and `s3:HeadObject` permissions, strictly scoped to `arn:aws:s3:::<bucket>/tenants/*`.
4. **Bucket Versioning & Lifecycle:** Enable S3 object versioning and 90-day expiration rules for deleted markers.

---

## 9. Final Verdict

### **APPROVED WITH REQUIRED CORRECTIONS**

**Justification:**  
The implementation exhibits high engineering quality, strict multi-tenant key validation matching PostgreSQL database constraints, atomic local storage operations, provider-agnostic abstractions, and zero ORM violations.

Before progressing to **Stage 4C-API-01B** (Image Processing Pipeline & APIs), the following minor corrections should be landed:
1. **SEC-01 (High):** Refactor `env.config.ts` so `NODE_ENV=production` strictly enforces S3 storage without silent fallback to local storage if `STORAGE_DRIVER` is omitted.
2. **SEC-04 (Medium):** Clarify or re-map `sha256Checksum` in `S3StorageDriver` so S3 ETag (MD5) is not conflated with the database SHA-256 hash.
3. **SEC-03 (Low):** Add `{ mode: 0o600 }` to `fs.promises.writeFile` in `LocalDiskStorageDriver`.
4. **SEC-06 (Low):** Remove redundant `@types/sharp` from `apps/api/package.json`.

All working-tree changes and untracked planning documents remain strictly preserved. No commits, merges, or pushes were performed.
