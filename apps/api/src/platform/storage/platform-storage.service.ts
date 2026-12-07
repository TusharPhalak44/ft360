import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import type { VerifiedTenantContext } from '@ft360/shared-types';
import { isValidUuid } from '../../common/uuid.util';
import {
  STORAGE_DRIVER,
  type StorageDriver,
  type StorageObjectStream,
} from './storage-driver.interface';
import { generateTenantStorageKey, validateTenantStorageKey } from './storage-key.util';

export interface StorageUploadPolicy {
  namespace: string;
  maxBytes?: number;
  allowedMimeTypes?: readonly string[];
}

export interface PutTenantObjectInput {
  ctx: VerifiedTenantContext;
  fileName: string;
  buffer: Buffer;
  mimeType: string;
  policy: StorageUploadPolicy;
  sha256Checksum?: string;
}

export interface PutTenantObjectResult {
  storageKey: string;
  byteSize: number;
  sha256Checksum: string;
  mimeType: string;
}

@Injectable()
export class PlatformStorageService {
  constructor(
    @Inject(STORAGE_DRIVER) private readonly storageDriver: StorageDriver,
  ) {}

  async putTenantObject(input: PutTenantObjectInput): Promise<PutTenantObjectResult> {
    this.assertValidTenantContext(input.ctx);

    const normalizedMime = input.mimeType.trim().toLowerCase();
    if (!normalizedMime) {
      throw new BadRequestException({
        code: 'INVALID_MIME_TYPE',
        message: 'Object MIME type is required.',
      });
    }

    if (
      input.policy.allowedMimeTypes &&
      input.policy.allowedMimeTypes.length > 0 &&
      !input.policy.allowedMimeTypes.includes(normalizedMime)
    ) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: `MIME type "${normalizedMime}" is not permitted for namespace "${input.policy.namespace}".`,
      });
    }

    if (
      input.policy.maxBytes !== undefined &&
      input.buffer.byteLength > input.policy.maxBytes
    ) {
      throw new PayloadTooLargeException({
        code: 'FILE_TOO_LARGE',
        message: `Object size ${input.buffer.byteLength} bytes exceeds maximum allowed ${input.policy.maxBytes} bytes.`,
      });
    }

    const storageKey = generateTenantStorageKey(
      input.ctx.tenantId,
      input.policy.namespace,
      input.fileName,
    );

    const sha256Checksum =
      input.sha256Checksum?.trim().toLowerCase() ||
      createHash('sha256').update(input.buffer).digest('hex');

    const stored = await this.storageDriver.putObject({
      storageKey,
      buffer: input.buffer,
      mimeType: normalizedMime,
      tenantId: input.ctx.tenantId,
      sha256Checksum,
    });

    return {
      storageKey: stored.storageKey,
      byteSize: stored.byteSize,
      sha256Checksum,
      mimeType: normalizedMime,
    };
  }

  async getTenantObject(
    ctx: VerifiedTenantContext,
    storageKey: string,
    expectedNamespace?: string,
  ): Promise<StorageObjectStream | null> {
    this.assertValidTenantContext(ctx);
    validateTenantStorageKey(storageKey, ctx.tenantId, expectedNamespace);
    return this.storageDriver.getObject({
      storageKey,
      tenantId: ctx.tenantId,
    });
  }

  async deleteTenantObject(
    ctx: VerifiedTenantContext,
    storageKey: string,
    expectedNamespace?: string,
  ): Promise<void> {
    this.assertValidTenantContext(ctx);
    validateTenantStorageKey(storageKey, ctx.tenantId, expectedNamespace);
    await this.storageDriver.deleteObject({
      storageKey,
      tenantId: ctx.tenantId,
    });
  }

  async tenantObjectExists(
    ctx: VerifiedTenantContext,
    storageKey: string,
    expectedNamespace?: string,
  ): Promise<boolean> {
    this.assertValidTenantContext(ctx);
    validateTenantStorageKey(storageKey, ctx.tenantId, expectedNamespace);
    return this.storageDriver.objectExists({
      storageKey,
      tenantId: ctx.tenantId,
    });
  }

  private assertValidTenantContext(ctx: VerifiedTenantContext): void {
    if (!ctx || !isValidUuid(ctx.tenantId) || !isValidUuid(ctx.actorUserId)) {
      throw new BadRequestException({
        code: 'INVALID_TENANT_CONTEXT',
        message: 'Verified tenant context is required for storage operations.',
      });
    }
  }
}
