import { BadRequestException } from '@nestjs/common';
import type { TenantBrandingAssetKind } from '@ft360/shared-types';

const ALLOWED_EXTENSIONS = new Set(['png', 'jpeg', 'jpg', 'webp']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_KEY_PATTERN =
  /^tenants\/([0-9a-fA-F-]{36})\/branding\/(logo_light|logo_dark|favicon)_([0-9a-fA-F-]{36})\.(png|jpeg|jpg|webp)$/;

/**
 * Generates an authoritative tenant-scoped object storage key adhering strictly
 * to database constraint chk_tba_storage_prefix:
 * `tenants/<tenant_id>/branding/<asset_kind_lowercase>_<asset_uuid>.<ext>`
 */
export function generateStorageKey(
  tenantId: string,
  assetKind: TenantBrandingAssetKind,
  assetId: string,
  extension: string,
): string {
  if (!tenantId || !UUID_REGEX.test(tenantId)) {
    throw new BadRequestException(`Invalid tenantId "${tenantId}" for storage key generation.`);
  }
  if (!assetId || !UUID_REGEX.test(assetId)) {
    throw new BadRequestException(`Invalid assetId "${assetId}" for storage key generation.`);
  }

  const cleanExt = extension.trim().replace(/^\./, '').toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(cleanExt)) {
    throw new BadRequestException(
      `Unsupported storage key extension "${cleanExt}". Permitted: png, jpeg, jpg, webp.`,
    );
  }

  const kindPrefix = assetKind.toLowerCase();
  return `tenants/${tenantId}/branding/${kindPrefix}_${assetId}.${cleanExt}`;
}

/**
 * Validates that an object storage key:
 * 1. Contains no path traversal sequences (.. or backslashes)
 * 2. Strictly matches the canonical tenant prefix `tenants/<tenantId>/branding/`
 * 3. Belongs strictly to the supplied tenantId (prevents cross-tenant access)
 * 4. Satisfies database constraint chk_tba_storage_prefix
 */
export function validateStorageKey(storageKey: string, tenantId: string): void {
  if (!storageKey || typeof storageKey !== 'string') {
    throw new BadRequestException('Storage key must be a non-empty string.');
  }

  if (!tenantId || !UUID_REGEX.test(tenantId)) {
    throw new BadRequestException(`Invalid tenantId "${tenantId}" for storage key validation.`);
  }

  if (storageKey.includes('..') || storageKey.includes('\\') || storageKey.includes('\0')) {
    throw new BadRequestException(
      `Security violation: storage key "${storageKey}" contains forbidden path traversal sequences.`,
    );
  }

  const match = STORAGE_KEY_PATTERN.exec(storageKey);
  if (!match) {
    throw new BadRequestException(
      `Invalid storage key format "${storageKey}". Expected: tenants/<tenant_id>/branding/<kind>_<uuid>.<ext>`,
    );
  }

  const keyTenantId = match[1];
  if (keyTenantId.toLowerCase() !== tenantId.toLowerCase()) {
    throw new BadRequestException(
      `Cross-tenant storage key violation: key belongs to tenant "${keyTenantId}" but active tenant is "${tenantId}".`,
    );
  }
}
