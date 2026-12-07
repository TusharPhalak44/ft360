import { BadRequestException } from '@nestjs/common';
import { isValidUuid } from '../../common/uuid.util';

const NAMESPACE_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const OBJECT_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
const GENERIC_TENANT_KEY_REGEX =
  /^tenants\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/([a-z0-9][a-z0-9_-]{0,63})\/(.+)$/;

/**
 * Builds a canonical tenant-isolated storage key:
 * `tenants/<tenant_id>/<namespace>/<object_file_name>`
 */
export function generateTenantStorageKey(
  tenantId: string,
  namespace: string,
  objectFileName: string,
): string {
  if (!isValidUuid(tenantId)) {
    throw new BadRequestException(`Invalid tenantId "${tenantId}" for storage key generation.`);
  }
  const cleanNamespace = namespace.trim().toLowerCase();
  if (!NAMESPACE_REGEX.test(cleanNamespace)) {
    throw new BadRequestException(`Invalid storage namespace "${namespace}".`);
  }
  const cleanFileName = objectFileName.trim().replace(/^\/+|\/+$/g, '');
  if (!cleanFileName || cleanFileName.includes('..') || cleanFileName.includes('\\')) {
    throw new BadRequestException(`Invalid storage object file name "${objectFileName}".`);
  }
  const segments = cleanFileName.split('/');
  if (segments.some((seg) => !OBJECT_SEGMENT_REGEX.test(seg))) {
    throw new BadRequestException(`Invalid storage object path segment in "${objectFileName}".`);
  }

  return `tenants/${tenantId.trim().toLowerCase()}/${cleanNamespace}/${segments.join('/')}`;
}

/**
 * Validates that a tenant-scoped object storage key:
 * 1. Contains no path traversal (`..`, `\`, `\0`)
 * 2. Matches `tenants/<tenantId>/<namespace>/<objectPath>`
 * 3. Belongs strictly to the supplied `tenantId` (prevents cross-tenant access)
 * 4. Optionally matches `expectedNamespace`
 */
export function validateTenantStorageKey(
  storageKey: string,
  tenantId: string,
  expectedNamespace?: string,
): void {
  if (!storageKey || typeof storageKey !== 'string') {
    throw new BadRequestException('Storage key must be a non-empty string.');
  }
  if (!isValidUuid(tenantId)) {
    throw new BadRequestException(`Invalid tenantId "${tenantId}" for storage key validation.`);
  }
  if (storageKey.includes('..') || storageKey.includes('\\') || storageKey.includes('\0')) {
    throw new BadRequestException(
      `Security violation: storage key "${storageKey}" contains forbidden path traversal sequences.`,
    );
  }

  const match = GENERIC_TENANT_KEY_REGEX.exec(storageKey);
  if (!match) {
    throw new BadRequestException(
      `Invalid storage key format "${storageKey}". Expected: tenants/<tenant_id>/<namespace>/<object_path>`,
    );
  }

  const [, keyTenantId, keyNamespace, objectPath] = match;
  if (keyTenantId.toLowerCase() !== tenantId.trim().toLowerCase()) {
    throw new BadRequestException(
      `Cross-tenant storage key violation: key belongs to tenant "${keyTenantId}" but active tenant is "${tenantId}".`,
    );
  }

  if (expectedNamespace && keyNamespace !== expectedNamespace.trim().toLowerCase()) {
    throw new BadRequestException(
      `Storage namespace mismatch: expected "${expectedNamespace}" but received "${keyNamespace}".`,
    );
  }

  const segments = objectPath.split('/');
  if (segments.some((seg) => !OBJECT_SEGMENT_REGEX.test(seg))) {
    throw new BadRequestException(
      `Invalid storage object path segment in key "${storageKey}".`,
    );
  }
}
