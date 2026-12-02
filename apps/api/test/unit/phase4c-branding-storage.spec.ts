import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { BadRequestException } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  generateStorageKey,
  validateStorageKey,
} from '../../src/modules/organization-branding/storage/storage-key.util';
import { LocalDiskStorageDriver } from '../../src/modules/organization-branding/storage/local-disk-storage.driver';
import { S3StorageDriver } from '../../src/modules/organization-branding/storage/s3-storage.driver';
import { storageDriverProvider } from '../../src/modules/organization-branding/storage/storage.provider';
import { STORAGE_DRIVER } from '../../src/modules/organization-branding/storage/storage-driver.interface';
import { loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import {
  BrandingAssetParamDto,
  UpdateTenantBrandingDto,
  UploadBrandingAssetParamDto,
} from '../../src/modules/organization-branding/organization-branding.dto';

const TENANT_1 = '0193630c-1234-7123-8123-0123456789ab';
const TENANT_2 = '0193630c-9999-7999-8999-999999999999';
const ASSET_ID_1 = '0193630c-5678-7456-9456-abcdef012345';

async function streamToBuffer(readable: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('Stage 4C — Organization Branding Contracts & Storage Foundation Suite', () => {
  // ===========================================================================
  // 1. Storage Key Utility & Database Constraint Alignment
  // ===========================================================================
  describe('Storage Key Utility (chk_tba_storage_prefix)', () => {
    it('generates a canonical tenant-scoped storage key for all valid asset kinds', () => {
      const keyLight = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');
      expect(keyLight).toBe(`tenants/${TENANT_1}/branding/logo_light_${ASSET_ID_1}.png`);

      const keyDark = generateStorageKey(TENANT_1, 'LOGO_DARK', ASSET_ID_1, '.WEBP');
      expect(keyDark).toBe(`tenants/${TENANT_1}/branding/logo_dark_${ASSET_ID_1}.webp`);

      const keyFavicon = generateStorageKey(TENANT_1, 'FAVICON', ASSET_ID_1, 'jpeg');
      expect(keyFavicon).toBe(`tenants/${TENANT_1}/branding/favicon_${ASSET_ID_1}.jpeg`);
    });

    it('rejects invalid tenantId and assetId with BadRequestException', () => {
      expect(() => generateStorageKey('not-a-uuid', 'LOGO_LIGHT', ASSET_ID_1, 'png')).toThrow(
        BadRequestException,
      );
      expect(() => generateStorageKey(TENANT_1, 'LOGO_LIGHT', 'not-a-uuid', 'png')).toThrow(
        BadRequestException,
      );
    });

    it('rejects forbidden file extensions for storage keys', () => {
      expect(() => generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'svg')).toThrow(
        BadRequestException,
      );
      expect(() => generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'exe')).toThrow(
        BadRequestException,
      );
      expect(() => generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'ico')).toThrow(
        BadRequestException,
      );
    });

    it('validates genuine keys successfully', () => {
      const key = `tenants/${TENANT_1}/branding/logo_light_${ASSET_ID_1}.png`;
      expect(() => validateStorageKey(key, TENANT_1)).not.toThrow();
    });

    it('rejects cross-tenant storage key tampering', () => {
      const key = `tenants/${TENANT_2}/branding/logo_light_${ASSET_ID_1}.png`;
      expect(() => validateStorageKey(key, TENANT_1)).toThrow(/cross-tenant/i);
    });

    it('rejects path traversal attempts in storage keys', () => {
      const traversalKey = `tenants/${TENANT_1}/branding/../../etc/passwd`;
      expect(() => validateStorageKey(traversalKey, TENANT_1)).toThrow(/path traversal/i);

      const backslashKey = `tenants/${TENANT_1}/branding\\logo_light_${ASSET_ID_1}.png`;
      expect(() => validateStorageKey(backslashKey, TENANT_1)).toThrow(/path traversal/i);
    });

    it('rejects malformed key formats that violate database check constraints', () => {
      expect(() => validateStorageKey(`tenants/${TENANT_1}/unapproved_folder/file.png`, TENANT_1)).toThrow(
        BadRequestException,
      );
      expect(() => validateStorageKey(`tenants/${TENANT_1}/branding/invalid_name.png`, TENANT_1)).toThrow(
        BadRequestException,
      );
    });
  });

  // ===========================================================================
  // 2. LocalDiskStorageDriver Implementation
  // ===========================================================================
  describe('LocalDiskStorageDriver', () => {
    let testStorageDir: string;
    let driver: LocalDiskStorageDriver;

    beforeAll(async () => {
      testStorageDir = path.join(os.tmpdir(), `ft360-branding-test-${randomUUID()}`);
      await fs.promises.mkdir(testStorageDir, { recursive: true });
      driver = new LocalDiskStorageDriver(testStorageDir);
    });

    afterAll(async () => {
      try {
        await fs.promises.rm(testStorageDir, { recursive: true, force: true });
      } catch {
        // cleanup ignore
      }
    });

    it('performs atomic write, stream read, existence check, and idempotent delete', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');
      const payload = Buffer.from('fake-png-binary-content-12345');

      // 1. Initial existence check
      const existsBefore = await driver.objectExists({ storageKey, tenantId: TENANT_1 });
      expect(existsBefore).toBe(false);

      // 2. Atomic Put
      const putResult = await driver.putObject({
        storageKey,
        buffer: payload,
        mimeType: 'image/png',
        tenantId: TENANT_1,
      });
      expect(putResult.storageKey).toBe(storageKey);
      expect(putResult.byteSize).toBe(payload.byteLength);

      // 3. Existence after put
      const existsAfter = await driver.objectExists({ storageKey, tenantId: TENANT_1 });
      expect(existsAfter).toBe(true);

      // 4. Stream Get
      const objectStream = await driver.getObject({ storageKey, tenantId: TENANT_1 });
      expect(objectStream).not.toBeNull();
      expect(objectStream!.contentLength).toBe(payload.byteLength);
      expect(objectStream!.mimeType).toBe('image/png');

      const retrievedBuffer = await streamToBuffer(objectStream!.stream);
      expect(retrievedBuffer.equals(payload)).toBe(true);

      // 5. Delete Object
      await driver.deleteObject({ storageKey, tenantId: TENANT_1 });
      const existsAfterDelete = await driver.objectExists({ storageKey, tenantId: TENANT_1 });
      expect(existsAfterDelete).toBe(false);

      // 6. Idempotent Delete (no error when deleting non-existent file)
      await expect(driver.deleteObject({ storageKey, tenantId: TENANT_1 })).resolves.not.toThrow();

      // 7. Get returns null for non-existent file
      const nonExistent = await driver.getObject({ storageKey, tenantId: TENANT_1 });
      expect(nonExistent).toBeNull();
    });

    it('creates local files with restrictive permissions (0o600)', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');
      const payload = Buffer.from('test-permissions-data');
      await driver.putObject({
        storageKey,
        buffer: payload,
        mimeType: 'image/png',
        tenantId: TENANT_1,
      });

      const filePath = path.resolve(testStorageDir, storageKey);
      const stat = await fs.promises.stat(filePath);
      expect(stat.isFile()).toBe(true);
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o777).toBe(0o600);
      }
    });

    it('cleans up temporary file if write or rename operation fails', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');
      const payload = Buffer.from('test-cleanup-data');
      const renameSpy = jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('EPERM mock error'));

      await expect(
        driver.putObject({
          storageKey,
          buffer: payload,
          mimeType: 'image/png',
          tenantId: TENANT_1,
        }),
      ).rejects.toThrow('EPERM mock error');

      renameSpy.mockRestore();

      // Verify no orphaned .tmp files remain in the tenant directory
      const parentDir = path.dirname(path.resolve(testStorageDir, storageKey));
      const entries = await fs.promises.readdir(parentDir);
      const tmpFiles = entries.filter((f) => f.includes('.tmp.'));
      expect(tmpFiles).toHaveLength(0);
    });

    it('rejects cross-tenant access attempts', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');
      await expect(
        driver.putObject({
          storageKey,
          buffer: Buffer.from('data'),
          mimeType: 'image/png',
          tenantId: TENANT_2,
        }),
      ).rejects.toThrow(/cross-tenant/i);
    });
  });

  // ===========================================================================
  // 3. S3StorageDriver Implementation
  // ===========================================================================
  describe('S3StorageDriver', () => {
    let mockS3Client: { send: jest.Mock };
    let s3Driver: S3StorageDriver;
    const bucketName = 'ft360-test-private-bucket';

    beforeEach(() => {
      mockS3Client = {
        send: jest.fn(),
      };
      s3Driver = new S3StorageDriver(bucketName, mockS3Client as unknown as S3Client);
    });

    it('enforces AES256 server-side encryption and propagates verified sha256 metadata', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_DARK', ASSET_ID_1, 'webp');
      const payload = Buffer.from('webp-binary-data');
      const testSha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

      mockS3Client.send.mockResolvedValueOnce({});

      const result = await s3Driver.putObject({
        storageKey,
        buffer: payload,
        mimeType: 'image/webp',
        tenantId: TENANT_1,
        sha256Checksum: testSha256,
      });

      expect(result.storageKey).toBe(storageKey);
      expect(result.byteSize).toBe(payload.byteLength);

      expect(mockS3Client.send).toHaveBeenCalledTimes(1);
      const command = mockS3Client.send.mock.calls[0][0];
      expect(command).toBeInstanceOf(PutObjectCommand);
      expect(command.input.Bucket).toBe(bucketName);
      expect(command.input.Key).toBe(storageKey);
      expect(command.input.Body).toBe(payload);
      expect(command.input.ContentType).toBe('image/webp');
      expect(command.input.ServerSideEncryption).toBe('AES256');
      expect(command.input.Metadata).toEqual({ sha256: testSha256 });
    });

    it('never exposes ETag as sha256Checksum and preserves genuine metadata checksum', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'FAVICON', ASSET_ID_1, 'png');
      const dummyStream = Readable.from(['s3-favicon-data']);
      const genuineSha = 'a1b2c3d4e5f678901234567890abcdef1234567890abcdef1234567890abcdef';

      mockS3Client.send.mockResolvedValueOnce({
        Body: dummyStream,
        ContentLength: 15,
        ContentType: 'image/png',
        ETag: '"d41d8cd98f00b204e9800998ecf8427e"',
        Metadata: { sha256: genuineSha },
      });

      const response = await s3Driver.getObject({ storageKey, tenantId: TENANT_1 });
      expect(response).not.toBeNull();
      expect(response!.contentLength).toBe(15);
      expect(response!.mimeType).toBe('image/png');
      expect(response!.etag).toBe('d41d8cd98f00b204e9800998ecf8427e');
      expect(response!.sha256Checksum).toBe(genuineSha);
      expect(response!.sha256Checksum).not.toBe('d41d8cd98f00b204e9800998ecf8427e');

      const streamContent = await streamToBuffer(response!.stream);
      expect(streamContent.toString()).toBe('s3-favicon-data');

      const command = mockS3Client.send.mock.calls[0][0];
      expect(command).toBeInstanceOf(GetObjectCommand);
      expect(command.input.Bucket).toBe(bucketName);
      expect(command.input.Key).toBe(storageKey);
    });

    it('correctly handles multipart ETags and represents missing checksum as undefined', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');
      const dummyStream = Readable.from(['multipart-s3-data']);

      mockS3Client.send.mockResolvedValueOnce({
        Body: dummyStream,
        ContentLength: 17,
        ContentType: 'image/png',
        ETag: '"d41d8cd98f00b204e9800998ecf8427e-4"',
        Metadata: {}, // No sha256 metadata supplied
      });

      const response = await s3Driver.getObject({ storageKey, tenantId: TENANT_1 });
      expect(response).not.toBeNull();
      expect(response!.etag).toBe('d41d8cd98f00b204e9800998ecf8427e-4');
      expect(response!.sha256Checksum).toBeUndefined();
    });

    it('returns null when S3 throws NoSuchKey or 404', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'FAVICON', ASSET_ID_1, 'png');

      mockS3Client.send.mockRejectedValueOnce({ name: 'NoSuchKey' });
      const res1 = await s3Driver.getObject({ storageKey, tenantId: TENANT_1 });
      expect(res1).toBeNull();

      mockS3Client.send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
      const res2 = await s3Driver.getObject({ storageKey, tenantId: TENANT_1 });
      expect(res2).toBeNull();
    });

    it('sends DeleteObjectCommand and HeadObjectCommand accurately', async () => {
      const storageKey = generateStorageKey(TENANT_1, 'LOGO_LIGHT', ASSET_ID_1, 'png');

      // Delete
      mockS3Client.send.mockResolvedValueOnce({});
      await s3Driver.deleteObject({ storageKey, tenantId: TENANT_1 });
      expect(mockS3Client.send.mock.calls[0][0]).toBeInstanceOf(DeleteObjectCommand);

      // Exists -> true
      mockS3Client.send.mockResolvedValueOnce({});
      const exists = await s3Driver.objectExists({ storageKey, tenantId: TENANT_1 });
      expect(exists).toBe(true);
      expect(mockS3Client.send.mock.calls[1][0]).toBeInstanceOf(HeadObjectCommand);

      // Exists -> false (NotFound)
      mockS3Client.send.mockRejectedValueOnce({ name: 'NotFound' });
      const notFound = await s3Driver.objectExists({ storageKey, tenantId: TENANT_1 });
      expect(notFound).toBe(false);
    });
  });

  // ===========================================================================
  // 4. Storage Driver Factory Provider
  // ===========================================================================
  describe('storageDriverProvider Factory', () => {
    it('provides the STORAGE_DRIVER injection token', () => {
      expect((storageDriverProvider as { provide: symbol }).provide).toBe(STORAGE_DRIVER);
    });

    it('creates LocalDiskStorageDriver when storage.driver is "local"', () => {
      const config = {
        storage: {
          driver: 'local',
          localRoot: './tmp/local-storage',
        },
      } as unknown as AppEnvConfig;

      const driver = (storageDriverProvider as { useFactory: (c: AppEnvConfig) => unknown }).useFactory(
        config,
      );
      expect(driver).toBeInstanceOf(LocalDiskStorageDriver);
    });

    it('creates S3StorageDriver when storage.driver is "s3"', () => {
      const config = {
        storage: {
          driver: 's3',
          localRoot: './storage',
          s3: {
            bucket: 'my-production-bucket',
            region: 'us-east-1',
          },
        },
      } as unknown as AppEnvConfig;

      const driver = (storageDriverProvider as { useFactory: (c: AppEnvConfig) => unknown }).useFactory(
        config,
      );
      expect(driver).toBeInstanceOf(S3StorageDriver);
    });

    it('throws error if S3 config is missing when storage.driver is "s3"', () => {
      const config = {
        storage: {
          driver: 's3',
          localRoot: './storage',
          s3: undefined,
        },
      } as unknown as AppEnvConfig;

      expect(() =>
        (storageDriverProvider as { useFactory: (c: AppEnvConfig) => unknown }).useFactory(config),
      ).toThrow(/S3 configuration is missing/i);
    });
  });

  // ===========================================================================
  // 5. Environment & Startup Validation for Storage
  // ===========================================================================
  describe('Storage Configuration & Validation (env.config.ts)', () => {
    const baseValidEnv: NodeJS.ProcessEnv = {
      DATABASE_MIGRATOR_URL: 'postgresql://ft360_migrator:pw1@localhost:5433/ft360_dev',
      DATABASE_APP_URL: 'postgresql://ft360_app:pw2@localhost:5433/ft360_dev',
    };

    it('defaults to local driver and ./storage root in development', () => {
      const config = loadAppConfig({ ...baseValidEnv, NODE_ENV: 'development' });
      expect(config.storage.driver).toBe('local');
      expect(config.storage.localRoot).toBe('./storage');
    });

    it('defaults to local driver in test environment when STORAGE_DRIVER is omitted', () => {
      const config = loadAppConfig({ ...baseValidEnv, NODE_ENV: 'test' });
      expect(config.storage.driver).toBe('local');
      expect(config.storage.localRoot).toBe('./storage');
    });

    it('rejects unsupported STORAGE_DRIVER values', () => {
      expect(() =>
        loadAppConfig({
          ...baseValidEnv,
          STORAGE_DRIVER: 'gcs',
        }),
      ).toThrow(/Invalid STORAGE_DRIVER/i);
    });

    it('rejects STORAGE_DRIVER="local" in production (security requirement)', () => {
      expect(() =>
        loadAppConfig({
          ...baseValidEnv,
          NODE_ENV: 'production',
          STORAGE_DRIVER: 'local',
          AUTH_JWT_SECRET: 'min-32-chars-long-production-jwt-secret-string',
        }),
      ).toThrow(/Security violation: STORAGE_DRIVER="local" is forbidden in production/i);
    });

    it('enforces S3 and rejects production when STORAGE_DRIVER is omitted and AWS_S3_BUCKET is missing', () => {
      expect(() =>
        loadAppConfig({
          ...baseValidEnv,
          NODE_ENV: 'production',
          AUTH_JWT_SECRET: 'min-32-chars-long-production-jwt-secret-string',
        }),
      ).toThrow(/Missing required environment variable: AWS_S3_BUCKET/i);
    });

    it('rejects production with STORAGE_DRIVER="s3" and missing AWS_S3_BUCKET or AWS_REGION', () => {
      expect(() =>
        loadAppConfig({
          ...baseValidEnv,
          NODE_ENV: 'production',
          STORAGE_DRIVER: 's3',
          AUTH_JWT_SECRET: 'min-32-chars-long-production-jwt-secret-string',
        }),
      ).toThrow(/Missing required environment variable: AWS_S3_BUCKET/i);

      expect(() =>
        loadAppConfig({
          ...baseValidEnv,
          NODE_ENV: 'production',
          STORAGE_DRIVER: 's3',
          AWS_S3_BUCKET: 'prod-bucket',
          AUTH_JWT_SECRET: 'min-32-chars-long-production-jwt-secret-string',
        }),
      ).toThrow(/Missing required environment variable: AWS_REGION/i);
    });

    it('loads valid S3 configuration in production when STORAGE_DRIVER is omitted', () => {
      const config = loadAppConfig({
        ...baseValidEnv,
        NODE_ENV: 'production',
        AWS_S3_BUCKET: 'prod-bucket',
        AWS_REGION: 'us-west-2',
        AWS_ACCESS_KEY_ID: 'test-key',
        AWS_SECRET_ACCESS_KEY: 'test-secret',
        AUTH_JWT_SECRET: 'min-32-chars-long-production-jwt-secret-string',
      });
      expect(config.storage.driver).toBe('s3');
      expect(config.storage.s3).toBeDefined();
      expect(config.storage.s3!.bucket).toBe('prod-bucket');
      expect(config.storage.s3!.region).toBe('us-west-2');
    });

    it('loads valid S3 configuration in production with explicit STORAGE_DRIVER="s3"', () => {
      const config = loadAppConfig({
        ...baseValidEnv,
        NODE_ENV: 'production',
        STORAGE_DRIVER: 's3',
        AWS_S3_BUCKET: 'prod-bucket',
        AWS_REGION: 'us-west-2',
        AWS_ACCESS_KEY_ID: 'test-key',
        AWS_SECRET_ACCESS_KEY: 'test-secret',
        AUTH_JWT_SECRET: 'min-32-chars-long-production-jwt-secret-string',
      });
      expect(config.storage.driver).toBe('s3');
      expect(config.storage.s3).toBeDefined();
      expect(config.storage.s3!.bucket).toBe('prod-bucket');
      expect(config.storage.s3!.region).toBe('us-west-2');
      expect(config.storage.s3!.accessKeyId).toBe('test-key');
      expect(config.storage.s3!.secretAccessKey).toBe('test-secret');
    });
  });

  // ===========================================================================
  // 6. Organization Branding DTOs Runtime Validation
  // ===========================================================================
  describe('Organization Branding DTOs Validation', () => {
    describe('UpdateTenantBrandingDto', () => {
      it('passes with all valid branding fields and hex colors', async () => {
        const dto = plainToInstance(UpdateTenantBrandingDto, {
          brandDisplayName: 'Acme International',
          tagline: 'Leading the future of enterprise funnel operations',
          primaryColorHex: '#2563EB',
          accentColorHex: '#0F172A',
          themeMode: 'SYSTEM',
          logoLightAssetId: ASSET_ID_1,
          logoDarkAssetId: null,
          faviconAssetId: null,
          supportEmail: 'help@acme.com',
          supportUrl: 'https://help.acme.com',
          emailFooterText: 'Acme Inc.',
          expectedVersion: 1,
        });

        const errors = await validate(dto);
        expect(errors).toHaveLength(0);
      });

      it('rejects invalid hex colors', async () => {
        const dto = plainToInstance(UpdateTenantBrandingDto, {
          primaryColorHex: 'not-hex',
          accentColorHex: '#12345', // 5 chars
          themeMode: 'LIGHT',
          expectedVersion: 1,
        });

        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThanOrEqual(2);
        const properties = errors.map((e) => e.property);
        expect(properties).toContain('primaryColorHex');
        expect(properties).toContain('accentColorHex');
      });

      it('rejects invalid themeMode and expectedVersion < 1', async () => {
        const dto = plainToInstance(UpdateTenantBrandingDto, {
          primaryColorHex: '#2563EB',
          accentColorHex: '#0F172A',
          themeMode: 'INVALID_MODE',
          expectedVersion: 0,
        });

        const errors = await validate(dto);
        const properties = errors.map((e) => e.property);
        expect(properties).toContain('themeMode');
        expect(properties).toContain('expectedVersion');
      });

      it('rejects invalid UUIDs and invalid URLs/emails', async () => {
        const dto = plainToInstance(UpdateTenantBrandingDto, {
          primaryColorHex: '#2563EB',
          accentColorHex: '#0F172A',
          themeMode: 'LIGHT',
          logoLightAssetId: 'bad-uuid',
          supportEmail: 'not-an-email',
          supportUrl: 'ftp://invalidscheme.com',
          expectedVersion: 2,
        });

        const errors = await validate(dto);
        const properties = errors.map((e) => e.property);
        expect(properties).toContain('logoLightAssetId');
        expect(properties).toContain('supportEmail');
        expect(properties).toContain('supportUrl');
      });
    });

    describe('UploadBrandingAssetParamDto', () => {
      it('accepts LOGO_LIGHT, LOGO_DARK, and FAVICON', async () => {
        for (const kind of ['LOGO_LIGHT', 'LOGO_DARK', 'FAVICON']) {
          const dto = plainToInstance(UploadBrandingAssetParamDto, { assetKind: kind });
          const errors = await validate(dto);
          expect(errors).toHaveLength(0);
        }
      });

      it('rejects unapproved asset kinds', async () => {
        const dto = plainToInstance(UploadBrandingAssetParamDto, { assetKind: 'HERO_BANNER' });
        const errors = await validate(dto);
        expect(errors).toHaveLength(1);
        expect(errors[0].property).toBe('assetKind');
      });
    });

    describe('BrandingAssetParamDto', () => {
      it('accepts valid UUID', async () => {
        const dto = plainToInstance(BrandingAssetParamDto, { assetId: ASSET_ID_1 });
        const errors = await validate(dto);
        expect(errors).toHaveLength(0);
      });

      it('rejects invalid UUID', async () => {
        const dto = plainToInstance(BrandingAssetParamDto, { assetId: 'invalid' });
        const errors = await validate(dto);
        expect(errors).toHaveLength(1);
        expect(errors[0].property).toBe('assetId');
      });
    });
  });
});
