import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type {
  StorageDriver,
  StorageDriverDeleteParams,
  StorageDriverGetParams,
  StorageDriverPutParams,
  StorageObjectStream,
} from './storage-driver.interface';
import { validateTenantStorageKey } from './storage-key.util';

export class S3StorageDriver implements StorageDriver {
  constructor(
    private readonly bucket: string,
    private readonly s3Client: S3Client,
  ) {
    if (!bucket || typeof bucket !== 'string') {
      throw new Error('S3StorageDriver requires a non-empty bucket name.');
    }
  }

  async putObject(
    params: StorageDriverPutParams,
  ): Promise<{ storageKey: string; byteSize: number }> {
    validateTenantStorageKey(params.storageKey, params.tenantId);

    const metadata: Record<string, string> = {};
    if (params.sha256Checksum && /^[0-9a-f]{64}$/i.test(params.sha256Checksum)) {
      metadata['sha256'] = params.sha256Checksum.toLowerCase();
    }

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: params.storageKey,
      Body: params.buffer,
      ContentType: params.mimeType,
      ServerSideEncryption: 'AES256',
      Metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    });

    await this.s3Client.send(command);

    return {
      storageKey: params.storageKey,
      byteSize: params.buffer.byteLength,
    };
  }

  async getObject(params: StorageDriverGetParams): Promise<StorageObjectStream | null> {
    validateTenantStorageKey(params.storageKey, params.tenantId);

    try {
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: params.storageKey,
      });

      const response = await this.s3Client.send(command);

      if (!response.Body) {
        return null;
      }

      const stream = response.Body as Readable;
      const cleanEtag = response.ETag ? response.ETag.replace(/"/g, '') : undefined;
      const rawMetadataSha = response.Metadata?.['sha256']?.trim().toLowerCase();
      const verifiedSha256 =
        rawMetadataSha && /^[0-9a-f]{64}$/.test(rawMetadataSha) ? rawMetadataSha : undefined;

      return {
        stream,
        contentLength: response.ContentLength ?? 0,
        mimeType: response.ContentType ?? 'application/octet-stream',
        sha256Checksum: verifiedSha256,
        etag: cleanEtag,
      };
    } catch (err: unknown) {
      const error = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (
        error.name === 'NoSuchKey' ||
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(params: StorageDriverDeleteParams): Promise<void> {
    validateTenantStorageKey(params.storageKey, params.tenantId);

    const command = new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: params.storageKey,
    });

    await this.s3Client.send(command);
  }

  async objectExists(params: StorageDriverGetParams): Promise<boolean> {
    validateTenantStorageKey(params.storageKey, params.tenantId);

    try {
      const command = new HeadObjectCommand({
        Bucket: this.bucket,
        Key: params.storageKey,
      });

      await this.s3Client.send(command);
      return true;
    } catch (err: unknown) {
      const error = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (
        error.name === 'NoSuchKey' ||
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404
      ) {
        return false;
      }
      throw err;
    }
  }
}
