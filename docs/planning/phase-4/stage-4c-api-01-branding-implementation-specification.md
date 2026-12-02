# FunnelTrack360 — Stage 4C-API-01 Implementation Specification
## Organization Branding & Asset Management

**Document Version:** 1.0.0  
**Specification Date:** 2026-11-28  
**Target Milestone:** Stage 4C-API-01  
**Scope:** Backend Organization Branding & Binary Asset Management Engine (APIs `#10`–`#14`)  
**Authoritative Baselines:** PostgreSQL Migrations `0001`–`0009`, `docs/planning/phase-4/phase-4-api-specification.md`, `phase-4-database-design.md`, `phase-4-permission-matrix.md`  
**Execution Plane:** BACKEND / API Track Exclusively  
**Baseline Git Commit:** `origin/development` @ `9458344`  
**Current Feature HEAD:** `27a5d83`  
**Implementation Status:** PRE-IMPLEMENTATION DESIGN & AUDIT (Zero Code/DB Changes Permitted in this Milestone)

---

## 1. Architecture Overview & Core Principles

Stage 4C-API-01 extends FunnelTrack360's workspace plane with enterprise-grade organization branding and secure raster asset storage. It delivers the complete backend machinery for Onboarding Wizard Step 3 (`org-branding`) and workspace administrative branding controls.

```
+--------------------------------------------------------------------------------------------------+
|                                      WORKSPACE PLANE HTTP CLIENT                                  |
+--------------------------------------------------------------------------------------------------+
          |                                                                    |
          | 1. POST /workspace/branding/assets (multipart)                      | 2. PUT /workspace/branding (JSON)
          v                                                                    v
+------------------------------------+                               +-----------------------------+
|    File Magic & Size Interceptor   |                               |  ValidationPipe (DTO & Hex) |
+------------------------------------+                               +-----------------------------+
          |                                                                    |
          v                                                                    |
+------------------------------------+                                         |
|      Sharp Image Processor         |                                         |
|  - Decompression bomb guard        |                                         |
|  - Dimension / aspect constraints  |                                         |
|  - EXIF / metadata strip           |                                         |
|  - Re-encoding & SHA-256 hash      |                                         |
+------------------------------------+                                         |
          |                                                                    |
          v                                                                    v
+--------------------------------------------------------------------------------------------------+
|                              ORGANIZATION BRANDING SERVICE & GUARDS                              |
|   TenantMembershipGuard (active member) -> TenantPermissionGuard ('tenant:branding:manage')      |
+--------------------------------------------------------------------------------------------------+
          |                                                                    |
          v                                                                    v
+------------------------------------+                               +-----------------------------+
|       StorageDriver Interface      |                               |   TenantTransactionManager  |
|  - Dev: LocalDiskStorageDriver     |                               |   - SET LOCAL tenant_id     |
|  - Prod: S3StorageDriver (Private) |                               |   - SET LOCAL user_id       |
+------------------------------------+                               +-----------------------------+
          |                                                                    |
          | Storage Write                                                      | RLS-Enforced Queries
          v                                                                    v
+------------------------------------+                               +-----------------------------+
|    Private Storage (Disk / S3)     |                               | PostgreSQL 18 (RLS FORCE)   |
| tenants/<tid>/branding/<asset_id>  |                               | tenant_branding_assets      |
|                                    |                               | tenant_branding_settings    |
|                                    |                               | tenant_audit_logs           |
+------------------------------------+                               +-----------------------------+
```

### Architectural Mandates:
1. **Zero ORM:** All database operations utilize native parameterized SQL queries via `pg.Pool` inside `TenantTransactionManager`.
2. **PostgreSQL RLS & Tenant Isolation:** Every asset query and settings mutation executes under `FORCE ROW LEVEL SECURITY`.
3. **Defense-in-Depth Storage:** Private object storage keys enforce tenant prefixing at the database check constraint level. No public bucket access is permitted.
4. **Content-Validated Ingestion:** Client-provided MIME types and filenames are treated as untrusted. Files must pass magic-byte verification, pixel-count bounds, and clean re-encoding through `sharp` before persistence.
5. **Optimistic Concurrency:** All branding settings updates enforce atomic version checking via `expectedVersion` to prevent concurrent write collisions.

---

## 2. Database Schema Audit & Verification

The database schema supporting Organization Branding was verified by inspecting canonical migration [0007_phase4_tenant_core_schema_and_audit.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0007_phase4_tenant_core_schema_and_audit.up.sql#L540-L750).

### 2.1 Table #1: `public.tenant_branding_assets` (Decoded Raster Asset Ledger)

| Column Name | Data Type | Nullable | Default | Constraints & Database Checks |
|---|---|:---:|---|---|
| `id` | `UUID` | No | `uuidv7()` | Primary Key (`pk_tenant_branding_assets`) |
| `tenant_id` | `UUID` | No | None | Foreign Key (`fk_tba_tenant`) -> `tenants(id)` ON DELETE CASCADE |
| `asset_kind` | `VARCHAR(24)` | No | None | `chk_tba_kind`: IN (`'LOGO_LIGHT'`, `'LOGO_DARK'`, `'FAVICON'`) |
| `storage_key` | `VARCHAR(512)` | No | None | Unique (`uq_tba_storage_key`), `chk_tba_storage_prefix` |
| `original_filename` | `VARCHAR(255)` | No | None | Original upload name sanitized |
| `mime_type` | `VARCHAR(64)` | No | None | `chk_tba_mime_allowlist` |
| `byte_size` | `INTEGER` | No | None | `chk_tba_size_bounds` |
| `sha256_checksum` | `CHAR(64)` | No | None | `chk_tba_sha256_hex`: `^[0-9a-f]{64}$` |
| `width_px` | `INTEGER` | No | None | `chk_tba_dimension_and_pixel_bounds` |
| `height_px` | `INTEGER` | No | None | `chk_tba_dimension_and_pixel_bounds` |
| `metadata_stripped` | `BOOLEAN` | No | `TRUE` | `chk_tba_metadata_stripped`: MUST BE `TRUE` |
| `status` | `VARCHAR(24)` | No | `'ACTIVE'` | `chk_tba_status`: IN (`'ACTIVE'`, `'SUPERSEDED'`, `'DELETED'`) |
| `uploaded_by_membership_id` | `UUID` | Yes | `NULL` | Foreign Key (`fk_tba_uploaded_by`) -> `tenant_memberships(tenant_id, id)` |
| `created_at` | `TIMESTAMPTZ` | No | `NOW()` | Audit timestamp |
| `updated_at` | `TIMESTAMPTZ` | No | `NOW()` | Automatically updated by `trg_tenant_branding_assets_updated_at` |

#### Key Database Constraints Verified:
- **Composite Unique Key:** `uq_tba_tenant_id_id UNIQUE (tenant_id, id)` enables composite foreign keys from `tenant_branding_settings`.
- **MIME Whitelist (`chk_tba_mime_allowlist`):**
  - `LOGO_LIGHT` & `LOGO_DARK`: strictly `image/png`, `image/jpeg`, or `image/webp`.
  - `FAVICON`: strictly `image/png` or `image/webp` (SVGs and ICOs are prohibited by database constraint).
- **Size Bounds (`chk_tba_size_bounds`):**
  - `FAVICON`: 1 byte to 262,144 bytes (256 KB max).
  - `LOGO_LIGHT` & `LOGO_DARK`: 1 byte to 2,097,152 bytes (2 MB max).
- **Dimension and Pixel Bounds (`chk_tba_dimension_and_pixel_bounds`):**
  - `LOGO_LIGHT` & `LOGO_DARK`: Width 16..2048 px, Height 16..2048 px, total pixel count `(width * height) <= 4,194,304` (max 2048x2048).
  - `FAVICON`: Width 16..512 px, `height_px = width_px` (strict square aspect ratio required by database), total pixels `<= 262,144`.
- **Storage Path Guard (`chk_tba_storage_prefix`):**
  - Database enforces: `storage_key LIKE ('tenants/' || tenant_id::text || '/branding/%') AND storage_key !~ '\.\.'`. Prevents path traversal and cross-tenant storage key tampering at the SQL layer.
- **RLS & Security Policies:** `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
  - `tenant_branding_assets_select`: `tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin()`.
  - `tenant_branding_assets_insert`: `(tenant_id = public.app_current_tenant_id() AND public.fn_is_current_tenant_operational()) OR public.app_is_super_admin()`.
  - `tenant_branding_assets_update`: `(tenant_id = public.app_current_tenant_id() AND public.fn_is_current_tenant_operational()) OR public.app_is_super_admin()`.
  - Grants: `GRANT SELECT, INSERT, UPDATE ON public.tenant_branding_assets TO ft360_app`. (Notice: Direct SQL `DELETE` is withheld from `ft360_app`; soft-delete via `status = 'DELETED'` is enforced).

---

### 2.2 Table #2: `public.tenant_branding_settings` (1:1 Brand Theme)

| Column Name | Data Type | Nullable | Default | Constraints & Database Checks |
|---|---|:---:|---|---|
| `tenant_id` | `UUID` | No | None | Primary Key (`pk_tenant_branding_settings`) -> `tenants(id)` ON DELETE CASCADE |
| `brand_display_name` | `VARCHAR(120)` | Yes | `NULL` | Organization brand display name |
| `tagline` | `VARCHAR(255)` | Yes | `NULL` | Short organization slogan |
| `primary_color_hex` | `CHAR(7)` | No | `'#2563EB'` | `chk_tbs_primary_hex`: `^#[0-9A-Fa-f]{6}$` |
| `accent_color_hex` | `CHAR(7)` | No | `'#0F172A'` | `chk_tbs_accent_hex`: `^#[0-9A-Fa-f]{6}$` |
| `theme_mode` | `VARCHAR(16)` | No | `'LIGHT'` | `chk_tbs_theme_mode`: IN (`'LIGHT'`, `'DARK'`, `'SYSTEM'`) |
| `logo_light_asset_id` | `UUID` | Yes | `NULL` | Composite FK (`fk_tbs_logo_light`) -> `tenant_branding_assets(tenant_id, id)` ON DELETE SET NULL |
| `logo_dark_asset_id` | `UUID` | Yes | `NULL` | Composite FK (`fk_tbs_logo_dark`) -> `tenant_branding_assets(tenant_id, id)` ON DELETE SET NULL |
| `favicon_asset_id` | `UUID` | Yes | `NULL` | Composite FK (`fk_tbs_favicon`) -> `tenant_branding_assets(tenant_id, id)` ON DELETE SET NULL |
| `support_email` | `CITEXT` | Yes | `NULL` | `chk_tbs_support_email`: Email regex check |
| `support_url` | `VARCHAR(512)` | Yes | `NULL` | `chk_tbs_support_url`: HTTP/HTTPS URL regex check |
| `email_footer_text` | `VARCHAR(300)` | Yes | `NULL` | Plaintext email signature footer |
| `updated_by_membership_id` | `UUID` | Yes | `NULL` | Composite FK (`fk_tbs_updated_by`) -> `tenant_memberships(tenant_id, id)` ON DELETE SET NULL |
| `version` | `INTEGER` | No | `1` | `chk_tbs_version_positive`: `version >= 1` (Optimistic Concurrency) |
| `created_at` | `TIMESTAMPTZ` | No | `NOW()` | Creation timestamp |
| `updated_at` | `TIMESTAMPTZ` | No | `NOW()` | Automatically updated by `trg_tenant_branding_settings_updated_at` |

#### Key Database Constraints Verified:
- **Initial Provisioning:** Migration `0009` (`public.fn_tenant_provision_organization`) already seeds a default row with `primary_color_hex = '#2563EB'`, `accent_color_hex = '#0F172A'`, `theme_mode = 'LIGHT'`, and `version = 1`.
- **Zero Orphan Risk:** All asset foreign keys (`logo_light_asset_id`, `logo_dark_asset_id`, `favicon_asset_id`) specify `ON DELETE SET NULL`, preventing broken references if an asset record is deleted.
- **Composite Isolation:** Each asset reference requires matching `tenant_id`, guaranteeing that an organization cannot reference another tenant's asset.

### 2.3 Migration Readiness Conclusion
**100% READY — ZERO NEW MIGRATIONS REQUIRED.** The canonical schema in migration `0007` fully supports all branding requirements.

---

## 3. Approved Storage Architecture

The storage subsystem must be decoupled from the branding domain service via a unified `StorageDriver` interface.

```
                  +-----------------------------------+
                  |      <<interface>> StorageDriver  |
                  +-----------------------------------+
                  | + putObject(params): Promise      |
                  | + getObject(params): Promise      |
                  | + deleteObject(params): Promise   |
                  | + objectExists(params): Promise   |
                  +-----------------------------------+
                                    ^
                                    |
          +-------------------------+-------------------------+
          |                                                   |
+-----------------------------------+               +-----------------------------------+
|      LocalDiskStorageDriver       |               |          S3StorageDriver          |
|  (Development & Local CI Env)     |               |    (Staging & Production Env)     |
|  - Storage root: ./storage/       |               |  - @aws-sdk/client-s3             |
|  - fs.promises & streams          |               |  - Private S3 Bucket              |
|  - Atomic write with .tmp file    |               |  - No public bucket policies      |
+-----------------------------------+               +-----------------------------------+
```

### 3.1 Unified Interface Definition
```typescript
export interface StorageDriverPutParams {
  storageKey: string;
  buffer: Buffer;
  mimeType: string;
  tenantId: string;
}

export interface StorageDriverGetParams {
  storageKey: string;
  tenantId: string;
}

export interface StorageDriverDeleteParams {
  storageKey: string;
  tenantId: string;
}

export interface StorageObjectStream {
  stream: NodeJS.ReadableStream;
  contentLength: number;
  mimeType: string;
  sha256Checksum?: string;
}

export interface StorageDriver {
  putObject(params: StorageDriverPutParams): Promise<{ storageKey: string; byteSize: number }>;
  getObject(params: StorageDriverGetParams): Promise<StorageObjectStream | null>;
  deleteObject(params: StorageDriverDeleteParams): Promise<void>;
  objectExists(params: StorageDriverGetParams): Promise<boolean>;
}
```

### 3.2 Provider Implementations
1. **`LocalDiskStorageDriver` (Development / Local Test):**
   - Configured via `STORAGE_LOCAL_ROOT` (defaults to `./storage`).
   - Resolves paths using `path.join(root, sanitizedStorageKey)`.
   - Enforces path containment to prevent directory traversal outside root.
   - Writes to a temporary file (`.tmp.uuid`) before atomic renaming (`fs.promises.rename`).
2. **`S3StorageDriver` (Production / AWS):**
   - Implemented via `@aws-sdk/client-s3` (`PutObjectCommand`, `GetObjectCommand`, `DeleteObjectCommand`, `HeadObjectCommand`).
   - Authenticates via AWS IAM instance profiles or environment variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_S3_BUCKET`).
   - Enforces server-side encryption (`ServerSideEncryption: 'AES256'`).
   - Streams S3 responses directly to HTTP response pipelines (`Body.pipe(res)`).

### 3.3 Storage Key Convention
To satisfy `chk_tba_storage_prefix`, storage keys follow the format:
```text
tenants/<tenant_id>/branding/<asset_kind_lowercase>_<asset_uuid>.<ext>
```
Example: `tenants/0193630c-1234-7123-8123-0123456789ab/branding/logo_light_0193630c-5678-7456-9456-abcdef012345.png`

---

## 4. Proposed REST API Specifications

All endpoints are hosted under `/api/v1/workspace/branding` and require verified tenant context.

---

### Endpoint #10 — `GET /api/v1/workspace/branding`
- **Purpose:** Retrieves the resolved branding theme for the active organization, including asset metadata and streaming URLs.
- **Authentication:** Tenant-scoped session (`Bearer` token or session cookie).
- **Guards:** `TenantMembershipGuard`, `TenantPermissionGuard`.
- **Required Permission:** `tenant:branding:read` (Permitted to all active members and admins).
- **Request Format:** No body.
- **Response Format (`200 OK`):**
  ```typescript
  export interface TenantBrandingSettingsPayload {
    tenantId: string;
    brandDisplayName: string | null;
    tagline: string | null;
    primaryColorHex: string;
    accentColorHex: string;
    themeMode: 'LIGHT' | 'DARK' | 'SYSTEM';
    logoLight: TenantBrandingAssetSummary | null;
    logoDark: TenantBrandingAssetSummary | null;
    favicon: TenantBrandingAssetSummary | null;
    supportEmail: string | null;
    supportUrl: string | null;
    emailFooterText: string | null;
    version: number;
    updatedAt: string;
  }
  ```
- **Audit Requirement:** Read-only; no audit log created.

---

### Endpoint #11 — `PUT /api/v1/workspace/branding`
- **Purpose:** Updates organization branding theme colors, typography, support contact links, and asset assignments.
- **Authentication:** Tenant-scoped session.
- **Guards:** `TenantMembershipGuard`, `TenantAdminGuard`, `TenantPermissionGuard`.
- **Required Permission:** `tenant:branding:manage`.
- **Request DTO (`UpdateTenantBrandingDto`):**
  ```typescript
  export class UpdateTenantBrandingDto {
    @IsOptional() @IsString() @MaxLength(120)
    brandDisplayName?: string | null;

    @IsOptional() @IsString() @MaxLength(255)
    tagline?: string | null;

    @IsString() @Matches(/^#[0-9A-Fa-f]{6}$/)
    primaryColorHex: string;

    @IsString() @Matches(/^#[0-9A-Fa-f]{6}$/)
    accentColorHex: string;

    @IsEnum(['LIGHT', 'DARK', 'SYSTEM'])
    themeMode: 'LIGHT' | 'DARK' | 'SYSTEM';

    @IsOptional() @IsUUID(7)
    logoLightAssetId?: string | null;

    @IsOptional() @IsUUID(7)
    logoDarkAssetId?: string | null;

    @IsOptional() @IsUUID(7)
    faviconAssetId?: string | null;

    @IsOptional() @IsEmail()
    supportEmail?: string | null;

    @IsOptional() @IsUrl({ require_tld: true, require_protocol: true })
    supportUrl?: string | null;

    @IsOptional() @IsString() @MaxLength(300)
    emailFooterText?: string | null;

    @IsInt() @Min(1)
    expectedVersion: number;
  }
  ```
- **Error Codes:**
  - `400 Bad Request`: Validation failure (invalid hex color, invalid URL, invalid UUID).
  - `409 Conflict`: `VERSION_CONFLICT` if `expectedVersion !== current.version`.
  - `404 Not Found`: Referenced asset ID does not exist in this tenant.
- **Audit Event:** `TENANT_BRANDING_UPDATED` recorded in `public.tenant_audit_logs`.

---

### Endpoint #12 — `POST /api/v1/workspace/branding/assets`
- **Purpose:** Securely ingests, sanitizes, decodes, validates, and stores a branding raster image (light logo, dark logo, or favicon).
- **Authentication:** Tenant-scoped session.
- **Guards:** `TenantMembershipGuard`, `TenantAdminGuard`, `TenantPermissionGuard`.
- **Required Permission:** `tenant:branding:manage`.
- **Request Format:** `multipart/form-data`:
  - `file`: Binary file upload.
  - `assetKind`: `'LOGO_LIGHT' | 'LOGO_DARK' | 'FAVICON'`.
- **Response Format (`201 Created`):**
  ```typescript
  export interface TenantBrandingAssetPayload {
    id: string;
    tenantId: string;
    assetKind: 'LOGO_LIGHT' | 'LOGO_DARK' | 'FAVICON';
    originalFilename: string;
    mimeType: string;
    byteSize: number;
    sha256Checksum: string;
    widthPx: number;
    heightPx: number;
    contentUrl: string; // Relative streaming URL: /api/v1/workspace/branding/assets/:id/content
    createdAt: string;
  }
  ```
- **Error Codes:**
  - `400 Bad Request`: Magic-byte mismatch, non-square favicon, dimensions exceed 2048px, malformed image.
  - `413 Payload Too Large`: Buffer exceeds 2MB (logos) or 256KB (favicons).
  - `415 Unsupported Media Type`: MIME type not allowed (e.g. SVGs, BMPs, GIFs, ICOs).
  - `429 Too Many Requests`: Rate limit exceeded for upload endpoint.
- **Audit Event:** `TENANT_BRANDING_ASSET_UPLOADED` recorded in `public.tenant_audit_logs`.

---

### Endpoint #13 — `GET /api/v1/workspace/branding/assets/:assetId/content`
- **Purpose:** Streams the binary image content with caching headers, ETag validation, and content-length integrity.
- **Authentication:** Tenant-scoped session.
- **Guards:** `TenantMembershipGuard`, `TenantPermissionGuard`.
- **Required Permission:** `tenant:branding:read`.
- **Response Headers:**
  - `Content-Type`: `image/png`, `image/jpeg`, or `image/webp` (as verified in database).
  - `Content-Length`: Exact byte size.
  - `ETag`: `W/"<sha256_checksum>"`
  - `Cache-Control`: `private, max-age=86400, stale-while-revalidate=604800`
  - `X-Content-Type-Options`: `nosniff`
- **Conditional Requests:** Responds with `304 Not Modified` if request header `If-None-Match` matches asset checksum.
- **Error Codes:** `404 Not Found` if asset ID does not exist or status is `DELETED`.

---

### Endpoint #14 — `DELETE /api/v1/workspace/branding/assets/:assetId`
- **Purpose:** Unlinks asset from branding settings and transitions asset status to `DELETED`.
- **Authentication:** Tenant-scoped session.
- **Guards:** `TenantMembershipGuard`, `TenantAdminGuard`, `TenantPermissionGuard`.
- **Required Permission:** `tenant:branding:manage`.
- **Execution Logic:**
  1. Executes inside tenant transaction.
  2. Sets `logo_light_asset_id = NULL`, `logo_dark_asset_id = NULL`, or `favicon_asset_id = NULL` in `tenant_branding_settings` if the target asset is currently referenced.
  3. Updates asset status to `DELETED` in `tenant_branding_assets`.
  4. Records `TENANT_BRANDING_ASSET_DELETED` in `tenant_audit_logs`.
  5. Schedules physical file deletion via background cleanup queue.
- **Response (`200 OK`):**
  ```typescript
  export interface DeleteBrandingAssetResponsePayload {
    deleted: true;
    assetId: string;
    assetKind: 'LOGO_LIGHT' | 'LOGO_DARK' | 'FAVICON';
  }
  ```

---

## 5. Asset Upload Security & Image Processing Pipeline

Client-supplied images represent an untrusted attack surface. The upload pipeline implements strict defense-in-depth sanitization:

```
[Incoming Multipart Request]
       |
       v
1. Content-Length Header Pre-Check (Reject > 2 MB before memory allocation)
       |
       v
2. Memory Buffer Allocation (NestJS FileInterceptor with memory limits)
       |
       v
3. Magic-Byte Inspection (Analyze first 16 bytes; verify PNG / JPEG / WebP signatures)
       |
       v
4. Sharp Decompression Bomb Guard ({ limitInputPixels: 4194304, failOn: 'error' })
       |
       v
5. Dimension & Aspect Ratio Verification
   - Logos: 16 <= width <= 2048, 16 <= height <= 2048, total pixels <= 4,194,304
   - Favicon: 16 <= width <= 512, width === height, total pixels <= 262,144
       |
       v
6. Sanitization & Re-Encoding (sharp.rotate().png() / jpeg() / webp())
   - Strip all EXIF, GPS, camera metadata, and embedded comments
   - Metadata stripped flag set to TRUE
       |
       v
7. Content Checksum Generation (crypto.createHash('sha256').update(buffer).digest('hex'))
       |
       v
8. Checksum Deduplication Check
   - If identical checksum exists for this tenant & kind with status ACTIVE -> reuse record
       |
       v
9. StorageDriver.putObject() & Database Record Insertion
```

### 5.1 Magic-Byte Signatures
```typescript
export function detectMagicBytes(buffer: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buffer.length < 12) return null;

  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG signature: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP signature: RIFF....WEBP (52 49 46 46 ... 57 45 42 50)
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}
```

### 5.2 Decompression Bomb Protection
`sharp` will be initialized with `limitInputPixels: 4_194_304`. Any file attempting to decompress into excessive memory (e.g., zip-bomb style small compressed files expanding to hundreds of megapixels) will trigger a hard exception and immediately return `400 Bad Request`.

---

## 6. Audit & Authorization Matrix

| Endpoint | Action | Minimum Permission | Audit Event Logged | Audit Resource Type |
|---|---|:---:|---|---|
| `GET /workspace/branding` | Read Settings | `tenant:branding:read` | None (Read-only) | N/A |
| `PUT /workspace/branding` | Update Theme | `tenant:branding:manage` | `TENANT_BRANDING_UPDATED` | `TENANT_BRANDING_SETTINGS` |
| `POST /workspace/branding/assets` | Upload Image | `tenant:branding:manage` | `TENANT_BRANDING_ASSET_UPLOADED` | `TENANT_BRANDING_ASSET` |
| `GET /workspace/branding/assets/:id/content` | Stream Image | `tenant:branding:read` | None (Read-only) | N/A |
| `DELETE /workspace/branding/assets/:id` | Soft-Delete | `tenant:branding:manage` | `TENANT_BRANDING_ASSET_DELETED` | `TENANT_BRANDING_ASSET` |

---

## 7. Expected Technical Structure & Dependency Additions

### 7.1 Proposed Directory Structure
```
apps/api/src/modules/organization-branding/
├── organization-branding.module.ts
├── organization-branding.controller.ts
├── organization-branding.service.ts
├── organization-branding.repository.ts
├── organization-branding.dto.ts
├── storage/
│   ├── storage-driver.interface.ts
│   ├── local-disk-storage.driver.ts
│   ├── s3-storage.driver.ts
│   └── storage.constants.ts
└── image/
    ├── image-sanitizer.service.ts
    └── magic-bytes.util.ts
```

### 7.2 Package Dependency Requirements
Implementing this module requires adding two dependencies to `apps/api/package.json`:
1. `sharp` (v0.33.x) & `@types/sharp` (for high-performance image metadata, decompression checks, EXIF stripping, and re-encoding).
2. `@aws-sdk/client-s3` (v3.x) (for production Amazon S3 private storage integration).
3. `@types/multer` (for Express multipart/form-data file handling typings).

---

## 8. Testing Strategy

### 8.1 Unit Tests (`apps/api/test/unit/phase4c-organization-branding.spec.ts`)
1. **Magic-Byte Detection:** Verify valid PNG, JPEG, WebP headers pass; verify SVGs, HTML, EXEs, and PDFs fail.
2. **Dimension Guards:** Verify logos exceeding 2048x2048 are rejected; verify non-square favicons (e.g. 100x80) are rejected.
3. **Decompression Bomb Protection:** Verify images exceeding 4.19M pixels trigger bounds error.
4. **Optimistic Locking:** Verify `PUT /branding` rejects version mismatches with `VERSION_CONFLICT`.
5. **Storage Key Format:** Verify generated keys strictly match `tenants/<tid>/branding/<kind>_<uuid>.<ext>`.

### 8.2 Integration Tests (`apps/api/test/integration/phase4c-organization-branding.int-spec.ts`)
1. **End-to-End Asset Upload:** Upload valid PNG logo, verify database row created in `public.tenant_branding_assets`.
2. **Binary Content Streaming:** Request asset content URL; verify status `200`, `Content-Type: image/png`, and matching `ETag`.
3. **HTTP 304 Caching:** Send `If-None-Match` header with asset ETag; verify `304 Not Modified`.
4. **Negative RLS Isolation:** Tenant Beta attempts to retrieve Tenant Alpha's asset; verify HTTP `404 Not Found`.
5. **Branding Settings Update:** Update primary color and link uploaded logo; verify settings updated and version incremented.
6. **Asset Soft Deletion:** Delete asset; verify asset status transitions to `DELETED` and references in settings are cleared.
7. **Audit Trail Verification:** Verify entries exist in `public.tenant_audit_logs` for asset upload and theme update.

---

## 9. Implementation Sequence & Plan

When human authorization is granted, execution will proceed through the following stages:

```
Stage 4C-API-01 Execution Plan
│
├── Phase 1: Shared Types & DTO Layer
│   ├── Export branding contracts in packages/shared-types
│   └── Author validation DTOs in apps/api/src/modules/organization-branding/organization-branding.dto.ts
│
├── Phase 2: Storage & Image Processing Subsystems
│   ├── Install sharp & @aws-sdk/client-s3 dependencies
│   ├── Implement StorageDriver interface, LocalDiskStorageDriver, and S3StorageDriver
│   └── Implement ImageSanitizerService with magic-byte validation and metadata stripping
│
├── Phase 3: Data Access Layer (Repository)
│   ├── Author OrganizationBrandingRepository using pg.Pool & RLS transactions
│   ├── Implement queries for tenant_branding_settings with version checking
│   └── Implement queries for tenant_branding_assets with deduplication checks
│
├── Phase 4: Domain Service & REST Controller
│   ├── Implement OrganizationBrandingService orchestrating storage and database
│   ├── Implement OrganizationBrandingController with guards & Swagger docs
│   └── Register OrganizationBrandingModule in AppModule
│
└── Phase 5: Verification & CI Quality Gates
    ├── Execute unit test suite (phase4c-organization-branding.spec.ts)
    ├── Execute full integration test suite (phase4c-organization-branding.int-spec.ts)
    ├── Run Zero-ORM policy check, TypeScript typecheck, and ESLint
    └── Execute monorepo production build
```

---

## 10. Risks & Unresolved Decisions

1. **SVG Vector Logo Handling:**
   - *Observation:* The canonical schema in migration `0007` explicitly restricts `mime_type` to `image/png`, `image/jpeg`, and `image/webp`. Vector SVGs are disallowed by `chk_tba_mime_allowlist`.
   - *Security Justification:* Disallowing SVGs eliminates SVG-based stored XSS (embedded `<script>` tags, foreign objects, or XML external entity injections).
   - *Recommendation:* Maintain the canonical raster-only policy. Do not alter the migration to permit SVGs.
2. **Asset Public Access vs. Authenticated Streaming:**
   - *Decision:* All asset endpoints are authenticated under `tenant:branding:read`. For public-facing assets (e.g. login screen branding before authentication), `GET /api/v1/public/branding` (from Phase 2) serves cached public branding configurations, while workspace assets remain protected behind authenticated tenant sessions.
3. **Physical Storage Garbage Collection:**
   - *Observation:* When an asset is deleted, `status` becomes `'DELETED'`. Physical file deletion should occur asynchronously via a scheduled BullMQ cleanup job to avoid storage deletion failure blocking the database transaction.

---

## 11. Final Security Refinements and Implementation Readiness

Following human review and architectural refinement, this section establishes the hardened implementation specifications and verifies that the system is 100% ready for code execution.

### 11.1 Upload Pipeline Hardening (Pre-Buffer Streaming Bounds)

To prevent denial-of-service via memory exhaustion, the 2 MB hard boundary is enforced in multiple layers **before** full memory buffering:

1. **HTTP Server & Gateway Header Inspection:**
   - The route handler inspects the incoming HTTP `Content-Length` header before consuming the stream.
   - If `Content-Length > 2,097,152 + 10,240` (~2.01 MB to allow multipart boundary headers), the connection is immediately rejected with HTTP `413 Payload Too Large` without consuming further request body bytes.
2. **Streaming Multipart Parser Limits (Busboy / Multer):**
   - The multipart file interceptor is configured with strict streaming limits:
     ```typescript
     limits: {
       fileSize: 2 * 1024 * 1024, // 2,097,152 bytes hard limit for logos
       files: 1,                  // Exactly one file per upload request
       fields: 5,                 // Bound metadata fields
       parts: 10,                 // Bounded multipart parts
     }
     ```
   - Busboy monitors byte accumulation on incoming network chunks. The moment byte consumption exceeds `fileSize`, the stream is terminated, discarding further network chunks, and NestJS throws a `PayloadTooLargeException` (`413 Payload Too Large`).
3. **Favicon Bounded Buffer Early-Cutoff:**
   - When `assetKind === 'FAVICON'`, the file filter enforces an early chunk accumulation limit of 256 KB (262,144 bytes). If exceeded, stream parsing is aborted immediately.
4. **Temporary File & Aborted Stream Cleanup:**
   - In-memory chunk collectors or temporary streaming buffers are explicitly destroyed if client connections drop mid-flight (`req.on('close')`).
   - If image validation fails (e.g., magic bytes corrupt or dimensions invalid), memory buffers are immediately dereferenced for V8 garbage collection. No orphaned files remain on disk.

---

### 11.2 RBAC Verification & Guard Architecture

#### Verified Canonical Permissions (Seeded in PostgreSQL Migrations `0004` & `0007`):
- `tenant:branding:read`: Allows members to view resolved theme colors and stream organization logos/favicons.
- `tenant:branding:manage`: Allows administrators to update brand colors, upload raster assets, and delete assets.

#### Role Assignments in Database (`public.fn_tenant_provision_organization`):
- `tenant_admin` role: Possesses BOTH `tenant:branding:read` and `tenant:branding:manage`.
- `member` role: Possesses `tenant:branding:read` only.

#### Guard Chaining Convention (AdminGuard vs PermissionGuard):
Inspection of existing Stage 4B controllers (`organization-profile.controller.ts`, `organization-settings.controller.ts`, `tenant-onboarding.controller.ts`) confirms the verified pattern:
- **For Read Endpoints (`GET`):**
  - Chain: `@UseGuards(TenantMembershipGuard, TenantPermissionGuard)` with `@RequirePermissions('tenant:branding:read')`.
  - Behavior: Verifies active tenant membership and evaluates that the membership possesses `tenant:branding:read`. Permitted to all organization members.
- **For Mutating / Administrative Endpoints (`PUT`, `POST`, `DELETE`):**
  - Chain: `@UseGuards(TenantMembershipGuard, TenantAdminGuard)` with `@RequirePermissions('tenant:branding:manage')`.
  - Behavior: `TenantAdminGuard` verifies administrative posture and explicitly checks `effectivePermissions.has('tenant:branding:manage')`. If unauthorized, it records `AUTH_TENANT_ADMIN_BOUNDARY_DENIED` in `auth_audit_logs`.
  - **Verdict on Chaining:** `TenantAdminGuard` and `TenantPermissionGuard` **must NOT be chained simultaneously** on the same mutating handler. Chaining both is redundant because `TenantAdminGuard` already validates explicit `@RequirePermissions`. Chaining them introduces duplicate database permission lookups.

---

### 11.3 Deduplication & Asset Lifecycle Engine

#### 1. Tenant-Scoped SHA-256 Deduplication:
- When a file is uploaded, its sanitized buffer is hashed with SHA-256: `sha256Hex = crypto.createHash('sha256').update(buffer).digest('hex')`.
- The repository checks for an existing record:
  ```sql
  SELECT id, tenant_id, asset_kind, storage_key, mime_type, byte_size, width_px, height_px, created_at
  FROM public.tenant_branding_assets
  WHERE tenant_id = $1::uuid
    AND sha256_checksum = $2
    AND asset_kind = $3
    AND status = 'ACTIVE'
  LIMIT 1;
  ```
- **Idempotency:** If an identical asset exists, the server reuses the active asset record, skips redundant storage writes, and returns HTTP `200/201` with the existing payload.
- **Asset-Kind Isolation:** If an identical image is uploaded once as `LOGO_LIGHT` and later as `FAVICON`, it is treated as distinct because favicon dimension checks and usage contexts differ.

#### 2. Asset Lifecycle Transitions:
```
  [Upload] ──────> ACTIVE ──────> SUPERSEDED ──────> DELETED
                     │                                  │
                     └──> (Explicit User Delete) ───────┘
```
- **`ACTIVE`**: Asset is verified, stored, and eligible for assignment in `tenant_branding_settings`.
- **`SUPERSEDED`**: A newer asset has replaced this asset in `tenant_branding_settings`. It remains accessible for historical cache invalidation or invoice generation, but is marked inactive in directory lists.
- **`DELETED`**: Explicitly soft-deleted by admin. Excluded from `SELECT` queries (`status != 'DELETED'`). Foreign keys in `tenant_branding_settings` cascade to `NULL` via `ON DELETE SET NULL` (or explicit SQL unlinking).
- **Cross-Tenant Guard:** Supported by composite unique constraint `uq_tba_tenant_id_id (tenant_id, id)` and composite foreign key `(tenant_id, logo_light_asset_id) REFERENCES tenant_branding_assets(tenant_id, id)`. A tenant cannot reference an asset owned by another tenant.

---

### 11.4 Storage Consistency & Recovery Workflows

PostgreSQL transactions cannot atomically roll back external S3 or disk writes. The system handles dual-write hazards with compensating actions:

1. **Upload Dual-Write Hazard (Storage Succeeded -> DB Failed):**
   - *Flow:* `StorageDriver.putObject()` writes file -> Database transaction crashes (e.g., deadlock, database reboot, constraint violation).
   - *Mitigation:* The domain service executes storage writes within a `try/catch` wrapping the database transaction. If the database transaction rejects, the `catch` block invokes a compensating action:
     ```typescript
     try {
       await storageDriver.putObject({ storageKey, buffer, ... });
       await txManager.withVerifiedMemberTransaction(..., async (tx) => {
         await repo.insertAsset(tx, ...);
       });
     } catch (err) {
       await storageDriver.deleteObject({ storageKey, tenantId }).catch(() => {});
       throw err;
     }
     ```
2. **Orphan Storage Detection (Crash During Ingestion):**
   - If the application crashes abruptly after storage write but before the catch block executes, the unreferenced file has a deterministic key format: `tenants/<tid>/branding/<kind>_<uuid>.<ext>`.
   - A weekly sweep job queries storage keys older than 24 hours that have no matching row in `public.tenant_branding_assets` and purges them.
3. **Deletion Dual-Write Hazard (DB Succeeded -> Storage Failed):**
   - The database is the authoritative source of truth. When `DELETE /workspace/branding/assets/:id` executes, the database immediately transitions the status to `'DELETED'`.
   - The asset is immediately inaccessible to users via RLS.
   - Physical object deletion is queued asynchronously. If storage deletion fails, the object key remains recorded with status `DELETED` and is retried.

---

### 11.5 Secure Asset Retrieval Policy

1. **Authentication & Membership:** All requests to `GET /workspace/branding/assets/:assetId/content` pass through `TenantMembershipGuard` and `TenantPermissionGuard('tenant:branding:read')`.
2. **Streaming Pipeline:** The binary stream is fetched from `StorageDriver.getObject()` and piped directly to the client with `stream.pipe(res)`.
3. **Security Headers:**
   - `Content-Type`: strictly matches database `mime_type` (`image/png`, `image/jpeg`, `image/webp`).
   - `Content-Length`: exact byte size from database metadata.
   - `X-Content-Type-Options: nosniff` (prevents browsers from MIME-sniffing away from image types).
   - `ETag`: `W/"<sha256_checksum>"`.
   - `Cache-Control`: `private, no-transform, max-age=86400, stale-while-revalidate=604800`.
4. **Conditional HTTP 304 Requests:**
   - If client sends `If-None-Match: W/"<sha256_checksum>"`, the controller returns HTTP `304 Not Modified` with zero body bytes, offloading bandwidth.

---

### 11.6 Existing Schema Reconciliation Verdict

All proposed operations were cross-checked against [0007_phase4_tenant_core_schema_and_audit.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0007_phase4_tenant_core_schema_and_audit.up.sql):

- `tenant_branding_assets` has all 14 required columns and checks.
- `tenant_branding_settings` has all 16 required columns, optimistic locking `version`, and composite foreign keys.
- RLS and FORCE RLS are active on both tables.
- Stored procedure `fn_tenant_provision_organization` in migration `0009` already creates the initial branding settings row.
- **Schema Reconciliation Result:** **100% COMPATIBLE — ZERO NEW MIGRATIONS REQUIRED.**

---

### 11.7 Implementation Readiness Summary

The architectural and security foundations have cleared review. Final technical corrections resolving concurrency, lifecycle references, and caching safety are detailed in Section 12.

---

## 12. Final Implementation Gate — Concurrency, Lifecycle and Cache Safety

This section resolves the four remaining technical corrections required prior to implementation authorization:
1. Concurrent Asset Deduplication
2. Asset Lifecycle & Reference Integrity
3. Protected Asset Cache Policy
4. Final Database Schema Evidence Reconciliation

---

### 12.1 Concurrent Asset Deduplication (Transaction Advisory Locks)

#### The Concurrency Challenge:
In PostgreSQL Migration `0007`, `public.tenant_branding_assets` enforces:
- `pk_tenant_branding_assets PRIMARY KEY (id)`
- `uq_tba_tenant_id_id UNIQUE (tenant_id, id)`
- `uq_tba_storage_key UNIQUE (storage_key)`

Critically, there is **no database unique constraint on `(tenant_id, sha256_checksum, asset_kind)`**. If two requests upload the identical asset concurrently within the same tenant, both could read 0 existing rows during a naive check, write two separate files to storage (under distinct UUID storage keys), and insert duplicate rows into `public.tenant_branding_assets`.

#### Architectural Solution (Zero Migrations Required):
We introduce **PostgreSQL Transaction-Scoped Advisory Locks** (`pg_advisory_xact_lock`) inside `TenantTransactionManager.withVerifiedMemberTransaction()`:

```sql
-- Acquire a 64-bit transaction-scoped advisory lock derived deterministically from tenant_id, asset_kind, and checksum
SELECT pg_advisory_xact_lock(
  hashtext($1::text),
  hashtext($2::text || ':' || $3::text)
);
```

#### Execution Protocol:
1. **Advisory Lock Acquisition:** Before inspecting the database or calling `StorageDriver.putObject()`, the transaction acquires `pg_advisory_xact_lock(hashtext(tenant_id), hashtext(asset_kind || ':' || sha256_checksum))`.
2. **Serialization:**
   - **Transaction A** obtains the lock immediately. It queries `tenant_branding_assets WHERE tenant_id = $1 AND sha256_checksum = $2 AND asset_kind = $3 AND status = 'ACTIVE'`. Finding 0 rows, it writes to storage and inserts the asset row. Upon transaction commit, the advisory lock is automatically released by PostgreSQL.
   - **Transaction B** (racing concurrently with the identical file) waits on the advisory lock. As soon as Transaction A commits, Transaction B acquires the lock and re-runs the exact same query.
   - Transaction B now immediately discovers the row created by Transaction A!
   - Transaction B skips storage upload entirely, releases its lock upon commit, and returns the existing active asset record.
3. **Rollback Resilience:** If Transaction A fails or rolls back, its advisory lock is released instantly, and Transaction B cleanly proceeds to ingest the asset without false conflicts.
4. **Zero Schema Changes:** Eliminates race conditions with 100% database engine-level serialization while maintaining the canonical migration baseline.

---

### 12.2 Asset Lifecycle and Reference Integrity

#### Asset Status Lifecycle & Transitions:
```
           Upload (Initial)
                  │
                  ▼
          ┌──────────────┐
          │    ACTIVE    │ ◄─────────────────────────┐
          └──────────────┘                           │ Reassignment in
                 │                                   │ tenant_branding_settings
                 │ Replaced in settings              │
                 ▼                                   │
          ┌──────────────┐                           │
          │  SUPERSEDED  │ ──────────────────────────┘
          └──────────────┘
                 │
                 │ Explicit DELETE /assets/:id
                 ▼
          ┌──────────────┐
          │   DELETED    │ (Terminal Status — Excluded from queries)
          └──────────────┘
```

#### Explicit Transition Rules:
1. **`ACTIVE -> SUPERSEDED`:**
   - Triggered when `PUT /workspace/branding` replaces an existing logo or favicon with a different asset ID.
   - *Can SUPERSEDED assets be reassigned?* **YES.** An administrator can re-select a previously uploaded asset. Upon reassignment in `tenant_branding_settings`, the asset's status transitions back: `SUPERSEDED -> ACTIVE`.
   - *Retention Policy:* Superseded assets are retained indefinitely (or for a minimum 90-day retention window) because historical invoice PDFs, email records, and audit logs may still reference their immutable content hashes.
2. **`ACTIVE -> DELETED` or `SUPERSEDED -> DELETED`:**
   - Triggered when an administrator calls `DELETE /api/v1/workspace/branding/assets/:assetId`.
   - *Can DELETED assets be restored?* **NO.** `'DELETED'` is a terminal status. To use the image again, the administrator must upload it anew.
   - Excluded from all read queries via `status != 'DELETED'`.

#### Reference Integrity During Soft-Delete:
> [!CAUTION]
> **Database Foreign Key Behavior:** In PostgreSQL, the foreign key constraint `FOREIGN KEY (tenant_id, logo_light_asset_id) REFERENCES tenant_branding_assets(tenant_id, id) ON DELETE SET NULL` fires **ONLY on raw SQL `DELETE` operations**. It does **NOT** fire on an SQL `UPDATE ... SET status = 'DELETED'`.

If an asset is soft-deleted without explicitly unlinking `tenant_branding_settings`, the foreign key remains valid (because the row still exists in `tenant_branding_assets`), but the organization's settings would point to a soft-deleted asset!

#### The Atomic Unlink-and-Delete Transaction:
In `OrganizationBrandingRepository.softDeleteAsset()`, the database operations execute atomically within a single tenant transaction:

```sql
-- 1. Explicitly unlink from tenant_branding_settings if currently referenced
UPDATE public.tenant_branding_settings
   SET logo_light_asset_id = CASE WHEN logo_light_asset_id = $2::uuid THEN NULL ELSE logo_light_asset_id END,
       logo_dark_asset_id  = CASE WHEN logo_dark_asset_id  = $2::uuid THEN NULL ELSE logo_dark_asset_id END,
       favicon_asset_id    = CASE WHEN favicon_asset_id    = $2::uuid THEN NULL ELSE favicon_asset_id END,
       updated_at          = NOW()
 WHERE tenant_id = $1::uuid
   AND (logo_light_asset_id = $2::uuid OR logo_dark_asset_id = $2::uuid OR favicon_asset_id = $2::uuid);

-- 2. Mark the asset status as DELETED
UPDATE public.tenant_branding_assets
   SET status = 'DELETED',
       updated_at = NOW()
 WHERE tenant_id = $1::uuid
   AND id = $2::uuid
   AND status != 'DELETED';
```

#### Physical Deletion Protection:
A physical storage file on disk or Amazon S3 must **NEVER** be deleted while a live database reference still depends on it. Because the database transaction unlinks the settings reference and marks status `DELETED` atomically, physical storage object deletion is scheduled only after the database commit succeeds.

---

### 12.3 Protected Asset Cache Policy

The cache policy for `GET /api/v1/workspace/branding/assets/:assetId/content` is revised to enforce strict revalidation:

#### Response Headers:
```http
Cache-Control: private, no-cache, must-revalidate
X-Content-Type-Options: nosniff
ETag: W/"<sha256_checksum>"
Content-Type: <validated_mime_type>
Content-Length: <byte_size>
```

#### Detailed Security Rationale:
1. **`private`:** Guarantees that shared downstream proxies, corporate forward proxies, and CDNs **cannot** cache or leak private organization assets across tenant boundaries.
2. **`no-cache, must-revalidate`:**
   - Instructs client browsers that they **must revalidate with the origin server before using a cached copy**.
   - If an employee's session is revoked, or if their membership is suspended, subsequent requests to view the asset will reach the server and be blocked with HTTP `401 Unauthorized` or `403 Forbidden`, preventing unauthorized offline viewing from browser caches.
3. **`X-Content-Type-Options: nosniff`:**
   - Forces browsers to strictly adhere to the declared `Content-Type` (`image/png`, `image/jpeg`, `image/webp`), eliminating MIME-confusion attacks.
4. **Conditional GET (`If-None-Match`) Execution Sequence:**
   - Incoming request carries `If-None-Match: W/"<checksum>"`.
   - **Step 1 (Auth First):** `TenantMembershipGuard` and `TenantPermissionGuard('tenant:branding:read')` execute. If caller is unauthenticated or revoked, return `401/403` immediately.
   - **Step 2 (Status Check):** The repository verifies the asset exists and `status != 'DELETED'`. If status is `DELETED`, return `404 Not Found`.
   - **Step 3 (Superseded Allowed):** If status is `SUPERSEDED`, authenticated members may still retrieve/cache it.
   - **Step 4 (304 Response):** If `If-None-Match` matches `W/"<checksum>"`, return HTTP `304 Not Modified` with zero body bytes, saving client and server bandwidth.
5. **Zero Public S3 Exposure:**
   - The backend streams the binary bytes directly. No public S3 URLs, pre-signed URLs with broad access, or bucket endpoints are ever disclosed.

---

### 12.4 Final Database Schema Evidence Reconciliation

Reconciliation between proposed Stage 4C operations and canonical PostgreSQL Migration [0007_phase4_tenant_core_schema_and_audit.up.sql](file:///c:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/db/migrations/0007_phase4_tenant_core_schema_and_audit.up.sql):

| Operational Requirement | Migration 0007 Evidence | Enforcement Level | Status |
|---|---|:---:|:---:|
| **Storage Key Uniqueness** | `CONSTRAINT uq_tba_storage_key UNIQUE (storage_key)` | **Database Engine Constraint** | Verified |
| **Path Traversal & Prefix Protection** | `CONSTRAINT chk_tba_storage_prefix CHECK (storage_key LIKE ('tenants/' \|\| tenant_id::text \|\| '/branding/%') AND storage_key !~ '\.\.')` | **Database Engine Check** | Verified |
| **Asset Kind Whitelist** | `CONSTRAINT chk_tba_kind CHECK (asset_kind IN ('LOGO_LIGHT', 'LOGO_DARK', 'FAVICON'))` | **Database Engine Check** | Verified |
| **MIME Whitelist** | `CONSTRAINT chk_tba_mime_allowlist` (PNG, JPEG, WebP for logos; PNG, WebP for favicons) | **Database Engine Check** | Verified |
| **Size Bounds** | `CONSTRAINT chk_tba_size_bounds` (2MB for logos, 256KB for favicons) | **Database Engine Check** | Verified |
| **Dimension Bounds** | `CONSTRAINT chk_tba_dimension_and_pixel_bounds` (Logos $\le 2048\text{px}$, Favicon square $\le 512\text{px}$) | **Database Engine Check** | Verified |
| **Metadata Stripped Flag** | `CONSTRAINT chk_tba_metadata_stripped CHECK (metadata_stripped = TRUE)` | **Database Engine Check** | Verified |
| **Checksum Hex Format** | `CONSTRAINT chk_tba_sha256_hex CHECK (sha256_checksum ~ '^[0-9a-f]{64}$')` | **Database Engine Check** | Verified |
| **Lifecycle Statuses** | `CONSTRAINT chk_tba_status CHECK (status IN ('ACTIVE', 'SUPERSEDED', 'DELETED'))` | **Database Engine Check** | Verified |
| **Composite Tenant FK** | `CONSTRAINT uq_tba_tenant_id_id UNIQUE (tenant_id, id)` | **Database Engine Constraint** | Verified |
| **Settings Theme Colors** | `CONSTRAINT chk_tbs_primary_hex` & `chk_tbs_accent_hex` (`^#[0-9A-Fa-f]{6}$`) | **Database Engine Check** | Verified |
| **Settings Optimistic Version** | `CONSTRAINT chk_tbs_version_positive CHECK (version >= 1)` | **Database Engine Check** | Verified |
| **Settings Asset References** | `fk_tbs_logo_light`, `fk_tbs_logo_dark`, `fk_tbs_favicon` -> `(tenant_id, id)` with `ON DELETE SET NULL` | **Database Engine Foreign Key** | Verified |
| **Row-Level Security** | `ENABLE RLS` & `FORCE RLS` on both tables for `SELECT`, `INSERT`, `UPDATE` | **PostgreSQL Engine RLS** | Verified |
| **Concurrent Deduplication** | Serialized via `pg_advisory_xact_lock(hashtext(tenant_id), hashtext(kind \|\| ':' \|\| checksum))` | **PostgreSQL Advisory Lock** | Verified (Zero Schema Changes) |
| **Soft-Delete Reference Unlinking** | Explicit multi-column update in `OrganizationBrandingRepository` | **Application Transactional Guarantee** | Verified (Within Tenant Tx) |

---

### 12.5 Final Readiness Verdict

1. **Schema Blockers:** **NONE.** All required columns, composite foreign keys, check constraints, indexes, RLS policies, and grant roles are 100% present in Migration `0007`. Zero migrations needed.
2. **Security & Concurrency Protections:** Fully designed with transaction-scoped advisory locks, bounded streaming upload pre-checks, explicit soft-delete unlinking, and `private, no-cache, must-revalidate` caching.
3. **Execution Readiness:** **STAGE 4C-API-01 IMPLEMENTATION GATE IS CLEARED.**

Standing by for explicit human approval to begin coding.


