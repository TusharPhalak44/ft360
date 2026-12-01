import { Readable } from 'node:stream';
import type { Response } from 'express';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  PayloadTooLargeException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';
import type {
  DeleteBrandingAssetResponsePayload,
  TenantBrandingSettingsPayload,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import type { RedisService } from '../../src/cache/redis.service';
import type { RequestWithVerifiedTenant } from '../../src/common/tenant-membership.guard';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import {
  detectMagicBytes,
  ImageProcessingService,
} from '../../src/modules/organization-branding/image-processing.service';
import { OrganizationBrandingController } from '../../src/modules/organization-branding/organization-branding.controller';
import { UpdateTenantBrandingDto } from '../../src/modules/organization-branding/organization-branding.dto';
import type {
  JoinedBrandingSettingsRow,
  OrganizationBrandingRepository,
  TenantBrandingAssetRow,
} from '../../src/modules/organization-branding/organization-branding.repository';
import { OrganizationBrandingService } from '../../src/modules/organization-branding/organization-branding.service';
import type { StorageDriver } from '../../src/modules/organization-branding/storage/storage-driver.interface';
import type { TenantAuditService } from '../../src/modules/tenant-audit/tenant-audit.service';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91404';
const USER_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91101';
const MEMBERSHIP_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91505';
const CORRELATION_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91606';
const ASSET_ID_LIGHT = '0195f3a2-7c40-7b12-9a10-4e8d21b91707';

const mockContext: VerifiedTenantContext = {
  tenantId: TENANT_ID,
  actorUserId: USER_ID,
  membershipId: MEMBERSHIP_ID,
  correlationId: CORRELATION_ID,
};

describe('Stage 4C-API-01B — Organization Branding & Asset Management Unit Suite', () => {
  // =========================================================================
  // 1. Image Processing & Sanitization Pipeline Tests
  // =========================================================================
  describe('1. ImageProcessingService Pipeline & Security Guards', () => {
    let service: ImageProcessingService;
    let validPngBuffer: Buffer;
    let validJpegBuffer: Buffer;
    let validWebpBuffer: Buffer;

    beforeAll(async () => {
      service = new ImageProcessingService();
      // Generate genuine test raster buffers dynamically with sharp
      validPngBuffer = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 37, g: 99, b: 235, alpha: 1 },
        },
      })
        .png()
        .toBuffer();

      validJpegBuffer = await sharp({
        create: {
          width: 120,
          height: 80,
          channels: 3,
          background: { r: 15, g: 23, b: 42 },
        },
      })
        .jpeg()
        .toBuffer();

      validWebpBuffer = await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 4,
          background: { r: 0, g: 200, b: 100, alpha: 1 },
        },
      })
        .webp()
        .toBuffer();
    });

    describe('Magic-Byte Detection', () => {
      it('correctly detects PNG magic bytes', () => {
        expect(detectMagicBytes(validPngBuffer)).toBe('image/png');
      });

      it('correctly detects JPEG magic bytes', () => {
        expect(detectMagicBytes(validJpegBuffer)).toBe('image/jpeg');
      });

      it('correctly detects WebP magic bytes', () => {
        expect(detectMagicBytes(validWebpBuffer)).toBe('image/webp');
      });

      it('returns null for SVG or HTML text files', () => {
        const svgBuffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>');
        expect(detectMagicBytes(svgBuffer)).toBeNull();

        const htmlBuffer = Buffer.from('<!DOCTYPE html><html><body>malicious</body></html>');
        expect(detectMagicBytes(htmlBuffer)).toBeNull();
      });

      it('returns null for short or empty buffers', () => {
        expect(detectMagicBytes(Buffer.from('short'))).toBeNull();
        expect(detectMagicBytes(Buffer.alloc(0))).toBeNull();
      });
    });

    describe('Image Sanitization & Re-encoding', () => {
      it('sanitizes and re-encodes a valid PNG logo, stripping metadata and generating authentic SHA-256', async () => {
        const result = await service.processAndSanitizeImage({
          buffer: validPngBuffer,
          assetKind: 'LOGO_LIGHT',
          originalFilename: 'company-logo.png',
        });

        expect(result.mimeType).toBe('image/png');
        expect(result.extension).toBe('png');
        expect(result.widthPx).toBe(64);
        expect(result.heightPx).toBe(64);
        expect(result.byteSize).toBeGreaterThan(0);
        expect(result.sha256Checksum).toMatch(/^[0-9a-f]{64}$/);
        expect(result.sanitizedBuffer).toBeInstanceOf(Buffer);
        expect(result.originalFilename).toBe('company-logo.png');
      });

      it('sanitizes and re-encodes a valid JPEG logo', async () => {
        const result = await service.processAndSanitizeImage({
          buffer: validJpegBuffer,
          assetKind: 'LOGO_DARK',
          originalFilename: 'dark_banner.jpg',
        });

        expect(result.mimeType).toBe('image/jpeg');
        expect(result.extension).toBe('jpeg');
        expect(result.widthPx).toBe(120);
        expect(result.heightPx).toBe(80);
        expect(result.sha256Checksum).toMatch(/^[0-9a-f]{64}$/);
      });

      it('sanitizes and re-encodes a valid square WebP favicon', async () => {
        const result = await service.processAndSanitizeImage({
          buffer: validWebpBuffer,
          assetKind: 'FAVICON',
          originalFilename: 'fav.webp',
        });

        expect(result.mimeType).toBe('image/webp');
        expect(result.extension).toBe('webp');
        expect(result.widthPx).toBe(32);
        expect(result.heightPx).toBe(32);
      });

      it('rejects JPEG for FAVICON asset kind', async () => {
        await expect(
          service.processAndSanitizeImage({
            buffer: validJpegBuffer,
            assetKind: 'FAVICON',
            originalFilename: 'favicon.jpg',
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it('rejects non-square favicon images with BadRequestException', async () => {
        const nonSquarePng = await sharp({
          create: {
            width: 64,
            height: 48,
            channels: 4,
            background: { r: 255, g: 0, b: 0, alpha: 1 },
          },
        })
          .png()
          .toBuffer();

        await expect(
          service.processAndSanitizeImage({
            buffer: nonSquarePng,
            assetKind: 'FAVICON',
            originalFilename: 'favicon.png',
          }),
        ).rejects.toThrow(/Favicon must be square/i);
      });

      it('rejects favicon exceeding 512x512 with BadRequestException', async () => {
        const oversizedFavicon = await sharp({
          create: {
            width: 600,
            height: 600,
            channels: 4,
            background: { r: 0, g: 0, b: 0, alpha: 1 },
          },
        })
          .png()
          .toBuffer();

        await expect(
          service.processAndSanitizeImage({
            buffer: oversizedFavicon,
            assetKind: 'FAVICON',
            originalFilename: 'favicon.png',
          }),
        ).rejects.toThrow(/dimensions must be between 16x16 and 512x512/i);
      });

      it('rejects logo exceeding 2048x2048 with BadRequestException', async () => {
        const oversizedLogo = await sharp({
          create: {
            width: 2500,
            height: 500,
            channels: 3,
            background: { r: 0, g: 0, b: 0 },
          },
        })
          .jpeg()
          .toBuffer();

        await expect(
          service.processAndSanitizeImage({
            buffer: oversizedLogo,
            assetKind: 'LOGO_LIGHT',
            originalFilename: 'wide.jpg',
          }),
        ).rejects.toThrow(/Logo dimensions must be between 16x16 and 2048x2048/i);
      });

      it('rejects buffer exceeding 2 MB limit for logos with PayloadTooLargeException', async () => {
        const hugeBuffer = Buffer.alloc(2 * 1024 * 1024 + 10);
        await expect(
          service.processAndSanitizeImage({
            buffer: hugeBuffer,
            assetKind: 'LOGO_LIGHT',
            originalFilename: 'huge.png',
          }),
        ).rejects.toThrow(PayloadTooLargeException);
      });

      it('rejects buffer exceeding 256 KB limit for favicons with PayloadTooLargeException', async () => {
        const hugeBuffer = Buffer.alloc(256 * 1024 + 10);
        await expect(
          service.processAndSanitizeImage({
            buffer: hugeBuffer,
            assetKind: 'FAVICON',
            originalFilename: 'huge.png',
          }),
        ).rejects.toThrow(PayloadTooLargeException);
      });

      it('rejects SVGs, HTML, and unrecognized media types with UnsupportedMediaTypeException', async () => {
        const svgContent = Buffer.from('<svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg>');
        await expect(
          service.processAndSanitizeImage({
            buffer: svgContent,
            assetKind: 'LOGO_LIGHT',
            originalFilename: 'vector.svg',
          }),
        ).rejects.toThrow(UnsupportedMediaTypeException);
      });

      it('rejects corrupted or truncated images with BadRequestException', async () => {
        // Truncate PNG header mid-way
        const corrupted = Buffer.from(validPngBuffer.subarray(0, 30));
        await expect(
          service.processAndSanitizeImage({
            buffer: corrupted,
            assetKind: 'LOGO_LIGHT',
            originalFilename: 'corrupt.png',
          }),
        ).rejects.toThrow(BadRequestException);
      });
    });
  });

  // =========================================================================
  // 2. Organization Branding Service Tests (APIs #10–#14 & Concurrency)
  // =========================================================================
  describe('2. OrganizationBrandingService Domain Machinery', () => {
    let service: OrganizationBrandingService;
    let repo: jest.Mocked<OrganizationBrandingRepository>;
    let txManager: jest.Mocked<TenantTransactionManager>;
    let auditService: jest.Mocked<TenantAuditService>;
    let redis: jest.Mocked<RedisService>;
    let imageProcessingService: jest.Mocked<ImageProcessingService>;
    let storageDriver: jest.Mocked<StorageDriver>;

    const mockTx: QueryExecutor = {
      query: jest.fn(),
    };

    const mockBrandingRow: JoinedBrandingSettingsRow = {
      tenant_id: TENANT_ID,
      brand_display_name: 'Acme Corp',
      tagline: 'Leading Funnel Optimization',
      primary_color_hex: '#2563EB',
      accent_color_hex: '#0F172A',
      theme_mode: 'LIGHT',
      logo_light_asset_id: ASSET_ID_LIGHT,
      logo_dark_asset_id: null,
      favicon_asset_id: null,
      support_email: 'support@acme.com',
      support_url: 'https://help.acme.com',
      email_footer_text: 'Acme Corp 2026',
      updated_by_membership_id: MEMBERSHIP_ID,
      version: 1,
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
      ll_id: ASSET_ID_LIGHT,
      ll_asset_kind: 'LOGO_LIGHT',
      ll_original_filename: 'acme-light.png',
      ll_mime_type: 'image/png',
      ll_byte_size: 10240,
      ll_sha256_checksum: 'a'.repeat(64),
      ll_width_px: 200,
      ll_height_px: 50,
      ll_created_at: new Date('2026-01-01T00:00:00Z'),
      ld_id: null,
      ld_asset_kind: null,
      ld_original_filename: null,
      ld_mime_type: null,
      ld_byte_size: null,
      ld_sha256_checksum: null,
      ld_width_px: null,
      ld_height_px: null,
      ld_created_at: null,
      fav_id: null,
      fav_asset_kind: null,
      fav_original_filename: null,
      fav_mime_type: null,
      fav_byte_size: null,
      fav_sha256_checksum: null,
      fav_width_px: null,
      fav_height_px: null,
      fav_created_at: null,
    };

    const mockAssetRow: TenantBrandingAssetRow = {
      id: ASSET_ID_LIGHT,
      tenant_id: TENANT_ID,
      asset_kind: 'LOGO_LIGHT',
      storage_key: `tenants/${TENANT_ID}/branding/logo_light_${ASSET_ID_LIGHT}.png`,
      original_filename: 'logo.png',
      mime_type: 'image/png',
      byte_size: 2048,
      sha256_checksum: 'b'.repeat(64),
      width_px: 120,
      height_px: 40,
      metadata_stripped: true,
      status: 'ACTIVE',
      uploaded_by_membership_id: MEMBERSHIP_ID,
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
    };

    beforeEach(() => {
      repo = {
        getBrandingWithAssets: jest.fn(),
        getRawSettings: jest.fn(),
        insertBrandingSettings: jest.fn(),
        updateBrandingSettings: jest.fn(),
        acquireDeduplicationLock: jest.fn(),
        findAssetByChecksum: jest.fn(),
        getAssetById: jest.fn(),
        insertAsset: jest.fn(),
        updateAssetStatus: jest.fn(),
        unlinkAssetFromSettings: jest.fn(),
      } as unknown as jest.Mocked<OrganizationBrandingRepository>;

      txManager = {
        withVerifiedMemberTransaction: jest.fn().mockImplementation((ctx, callback) => {
          return callback(mockTx, MEMBERSHIP_ID);
        }),
      } as unknown as jest.Mocked<TenantTransactionManager>;

      auditService = {
        recordTenantEvent: jest.fn().mockResolvedValue(undefined),
        computeFieldDiff: jest.fn().mockReturnValue({
          changedFields: ['primaryColorHex'],
          beforeState: { primaryColorHex: '#2563EB' },
          afterState: { primaryColorHex: '#10B981' },
        }),
      } as unknown as jest.Mocked<TenantAuditService>;

      redis = {
        getTenantJson: jest.fn().mockResolvedValue(null),
        setTenantJson: jest.fn().mockResolvedValue(undefined),
        deleteTenantKey: jest.fn().mockResolvedValue(undefined),
      } as unknown as jest.Mocked<RedisService>;

      imageProcessingService = {
        processAndSanitizeImage: jest.fn(),
      } as unknown as jest.Mocked<ImageProcessingService>;

      storageDriver = {
        putObject: jest.fn().mockResolvedValue({
          storageKey: `tenants/${TENANT_ID}/branding/logo_light_${ASSET_ID_LIGHT}.png`,
          byteSize: 2048,
        }),
        getObject: jest.fn(),
        deleteObject: jest.fn().mockResolvedValue(undefined),
        objectExists: jest.fn().mockResolvedValue(true),
      };

      service = new OrganizationBrandingService(
        repo,
        txManager,
        auditService,
        redis,
        imageProcessingService,
        storageDriver,
      );
    });

    describe('getBranding (API #10)', () => {
      it('returns cached branding payload directly when present in Redis', async () => {
        const cachedPayload: TenantBrandingSettingsPayload = {
          tenantId: TENANT_ID,
          brandDisplayName: 'Cached Brand',
          tagline: 'Cached Tagline',
          primaryColorHex: '#2563EB',
          accentColorHex: '#0F172A',
          themeMode: 'SYSTEM',
          logoLight: null,
          logoDark: null,
          favicon: null,
          supportEmail: null,
          supportUrl: null,
          emailFooterText: null,
          version: 2,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        };

        redis.getTenantJson.mockResolvedValueOnce(cachedPayload);

        const result = await service.getBranding(mockContext);
        expect(result).toEqual(cachedPayload);
        expect(txManager.withVerifiedMemberTransaction).not.toHaveBeenCalled();
      });

      it('falls back to PostgreSQL on cache miss and populates Redis', async () => {
        redis.getTenantJson.mockResolvedValueOnce(null);
        repo.getBrandingWithAssets.mockResolvedValueOnce(mockBrandingRow);

        const result = await service.getBranding(mockContext);

        expect(result.brandDisplayName).toBe('Acme Corp');
        expect(result.primaryColorHex).toBe('#2563EB');
        expect(result.logoLight).not.toBeNull();
        expect(result.logoLight!.id).toBe(ASSET_ID_LIGHT);
        expect(result.logoLight!.contentUrl).toBe(
          `/api/v1/workspace/branding/assets/${ASSET_ID_LIGHT}/content`,
        );

        expect(redis.setTenantJson).toHaveBeenCalledWith(
          TENANT_ID,
          'branding',
          'active',
          result,
          300,
        );
      });

      it('returns default branding settings when no row exists yet', async () => {
        redis.getTenantJson.mockResolvedValueOnce(null);
        repo.getBrandingWithAssets.mockResolvedValueOnce(null);

        const result = await service.getBranding(mockContext);

        expect(result.tenantId).toBe(TENANT_ID);
        expect(result.brandDisplayName).toBeNull();
        expect(result.primaryColorHex).toBe('#2563EB');
        expect(result.accentColorHex).toBe('#0F172A');
        expect(result.themeMode).toBe('LIGHT');
        expect(result.version).toBe(1);
        expect(result.logoLight).toBeNull();
      });
    });

    describe('updateBranding (API #11)', () => {
      const updateDto: UpdateTenantBrandingDto = {
        brandDisplayName: 'Acme Renovated',
        tagline: 'Better funnels',
        primaryColorHex: '#10B981',
        accentColorHex: '#1E293B',
        themeMode: 'DARK',
        logoLightAssetId: ASSET_ID_LIGHT,
        logoDarkAssetId: null,
        faviconAssetId: null,
        supportEmail: 'hello@acme.com',
        supportUrl: 'https://acme.com/support',
        emailFooterText: 'Acme Inc.',
        expectedVersion: 1,
      };

      it('updates branding settings, invalidates Redis cache, and emits audit event', async () => {
        repo.getRawSettings.mockResolvedValueOnce(mockBrandingRow);
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        repo.updateBrandingSettings.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 2,
          primary_color_hex: '#10B981',
        });
        repo.getBrandingWithAssets.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 2,
          primary_color_hex: '#10B981',
        });

        const result = await service.updateBranding(mockContext, updateDto);

        expect(result.version).toBe(2);
        expect(result.primaryColorHex).toBe('#10B981');
        expect(redis.deleteTenantKey).toHaveBeenCalledWith(TENANT_ID, 'branding', 'active');
        expect(auditService.recordTenantEvent).toHaveBeenCalledWith(
          mockTx,
          mockContext,
          expect.objectContaining({
            eventType: 'TENANT_BRANDING_UPDATED',
            resourceType: 'BRANDING',
            resourceId: TENANT_ID,
          }),
        );
      });

      it('enforces optimistic concurrency and throws ConflictException on version mismatch', async () => {
        repo.getRawSettings.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 5, // current DB version is 5, but client expected 1
        });

        await expect(service.updateBranding(mockContext, updateDto)).rejects.toThrow(
          ConflictException,
        );
        expect(repo.updateBrandingSettings).not.toHaveBeenCalled();
      });

      it('rejects update if referenced asset is missing with BadRequestException', async () => {
        repo.getRawSettings.mockResolvedValueOnce(mockBrandingRow);
        repo.getAssetById.mockResolvedValueOnce(null); // referenced asset not found

        await expect(service.updateBranding(mockContext, updateDto)).rejects.toThrow(
          BadRequestException,
        );
      });

      it('rejects update if referenced asset kind does not match slot', async () => {
        repo.getRawSettings.mockResolvedValueOnce(mockBrandingRow);
        repo.getAssetById.mockResolvedValueOnce({
          ...mockAssetRow,
          asset_kind: 'FAVICON', // assigned to logoLightAssetId slot!
        });

        await expect(service.updateBranding(mockContext, updateDto)).rejects.toThrow(
          /is of kind FAVICON, but was assigned to slot LOGO_LIGHT/i,
        );
      });

      it('rejects update if referenced asset is marked DELETED', async () => {
        repo.getRawSettings.mockResolvedValueOnce(mockBrandingRow);
        repo.getAssetById.mockResolvedValueOnce({
          ...mockAssetRow,
          status: 'DELETED',
        });

        await expect(service.updateBranding(mockContext, updateDto)).rejects.toThrow(
          /Cannot assign deleted asset/i,
        );
      });

      it('reactivates SUPERSEDED asset to ACTIVE when re-selected', async () => {
        repo.getRawSettings.mockResolvedValueOnce(mockBrandingRow);
        repo.getAssetById.mockResolvedValueOnce({
          ...mockAssetRow,
          status: 'SUPERSEDED',
        });
        repo.updateBrandingSettings.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 2,
        });
        repo.getBrandingWithAssets.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 2,
        });

        await service.updateBranding(mockContext, updateDto);

        expect(repo.updateAssetStatus).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          ASSET_ID_LIGHT,
          'ACTIVE',
        );
      });

      it('transitions previously referenced asset to SUPERSEDED when replaced', async () => {
        const OLD_LOGO_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b91999';
        repo.getRawSettings.mockResolvedValueOnce({
          ...mockBrandingRow,
          logo_light_asset_id: OLD_LOGO_ID,
        });
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        repo.updateBrandingSettings.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 2,
        });
        repo.getBrandingWithAssets.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 2,
        });

        await service.updateBranding(mockContext, updateDto);

        expect(repo.updateAssetStatus).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          OLD_LOGO_ID,
          'SUPERSEDED',
        );
      });

      it('creates initial branding settings when no row exists and expectedVersion is 1', async () => {
        repo.getRawSettings.mockResolvedValueOnce(null);
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        repo.insertBrandingSettings.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 1,
        });
        repo.getBrandingWithAssets.mockResolvedValueOnce({
          ...mockBrandingRow,
          version: 1,
        });

        const result = await service.updateBranding(mockContext, updateDto);
        expect(result.version).toBe(1);
        expect(repo.insertBrandingSettings).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          updateDto,
          MEMBERSHIP_ID,
        );
      });

      it('SEC-07: traps code 23505 on initial insert and throws BRANDING_SETTINGS_ALREADY_INITIALIZED', async () => {
        repo.getRawSettings.mockResolvedValueOnce(null); // concurrent request 2 also saw null
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        const uniqueErr = new Error('duplicate key value violates unique constraint "pk_tenant_branding_settings"') as Error & {
          code: string;
          constraint: string;
        };
        uniqueErr.code = '23505';
        uniqueErr.constraint = 'pk_tenant_branding_settings';
        repo.insertBrandingSettings.mockRejectedValueOnce(uniqueErr);

        let thrownError: ConflictException | undefined;
        try {
          await service.updateBranding(mockContext, updateDto);
        } catch (err: unknown) {
          thrownError = err as ConflictException;
        }

        expect(thrownError).toBeInstanceOf(ConflictException);
        const res = thrownError!.getResponse() as { code?: string };
        expect(res.code).toBe('BRANDING_SETTINGS_ALREADY_INITIALIZED');
      });

      it('SEC-07: does not trap unrelated unique constraint violations during initial insert', async () => {
        repo.getRawSettings.mockResolvedValueOnce(null);
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        const unrelatedErr = new Error('duplicate key on other_table') as Error & {
          code: string;
          constraint: string;
        };
        unrelatedErr.code = '23505';
        unrelatedErr.constraint = 'uq_unrelated_table';
        repo.insertBrandingSettings.mockRejectedValueOnce(unrelatedErr);

        await expect(service.updateBranding(mockContext, updateDto)).rejects.toThrow(
          'duplicate key on other_table',
        );
      });
    });

    describe('uploadAsset (API #12 & Deduplication)', () => {
      const mockProcessed = {
        sanitizedBuffer: Buffer.from('sanitized-image-bytes'),
        mimeType: 'image/png' as const,
        extension: 'png' as const,
        widthPx: 100,
        heightPx: 100,
        byteSize: 2048,
        sha256Checksum: 'c'.repeat(64),
        originalFilename: 'safe_logo.png',
      };

      it('acquires advisory lock and reuses existing ACTIVE asset without storage or DB writes', async () => {
        imageProcessingService.processAndSanitizeImage.mockResolvedValueOnce(mockProcessed);
        repo.findAssetByChecksum.mockResolvedValueOnce(mockAssetRow); // existing ACTIVE asset found

        const result = await service.uploadAsset(
          mockContext,
          { buffer: Buffer.from('raw'), originalname: 'logo.png' },
          'LOGO_LIGHT',
        );

        expect(repo.acquireDeduplicationLock).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          'LOGO_LIGHT',
          mockProcessed.sha256Checksum,
        );
        expect(storageDriver.putObject).not.toHaveBeenCalled();
        expect(repo.insertAsset).not.toHaveBeenCalled();
        expect(result.id).toBe(mockAssetRow.id);
      });

      it('reactivates existing SUPERSEDED asset to ACTIVE on upload', async () => {
        imageProcessingService.processAndSanitizeImage.mockResolvedValueOnce(mockProcessed);
        repo.findAssetByChecksum.mockResolvedValueOnce({
          ...mockAssetRow,
          status: 'SUPERSEDED',
        });
        repo.updateAssetStatus.mockResolvedValueOnce({
          ...mockAssetRow,
          status: 'ACTIVE',
        });

        const result = await service.uploadAsset(
          mockContext,
          { buffer: Buffer.from('raw'), originalname: 'logo.png' },
          'LOGO_LIGHT',
        );

        expect(repo.updateAssetStatus).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          mockAssetRow.id,
          'ACTIVE',
        );
        expect(result.id).toBe(mockAssetRow.id);
      });

      it('writes to storage and inserts DB record for new unique asset', async () => {
        imageProcessingService.processAndSanitizeImage.mockResolvedValueOnce(mockProcessed);
        repo.findAssetByChecksum.mockResolvedValueOnce(null); // no existing asset
        repo.insertAsset.mockResolvedValueOnce(mockAssetRow);

        const result = await service.uploadAsset(
          mockContext,
          { buffer: Buffer.from('raw'), originalname: 'logo.png' },
          'LOGO_LIGHT',
        );

        expect(storageDriver.putObject).toHaveBeenCalledWith(
          expect.objectContaining({
            mimeType: 'image/png',
            tenantId: TENANT_ID,
            sha256Checksum: mockProcessed.sha256Checksum,
          }),
        );
        expect(repo.insertAsset).toHaveBeenCalled();
        expect(auditService.recordTenantEvent).toHaveBeenCalledWith(
          mockTx,
          mockContext,
          expect.objectContaining({
            eventType: 'TENANT_BRANDING_ASSET_UPLOADED',
            resourceType: 'BRANDING',
            resourceId: mockAssetRow.id,
          }),
        );
        expect(result.id).toBe(mockAssetRow.id);
      });

      it('performs compensating storage cleanup if database insert fails', async () => {
        imageProcessingService.processAndSanitizeImage.mockResolvedValueOnce(mockProcessed);
        repo.findAssetByChecksum.mockResolvedValueOnce(null);
        repo.insertAsset.mockRejectedValueOnce(new Error('PostgreSQL unique constraint violation'));

        await expect(
          service.uploadAsset(
            mockContext,
            { buffer: Buffer.from('raw'), originalname: 'logo.png' },
            'LOGO_LIGHT',
          ),
        ).rejects.toThrow('PostgreSQL unique constraint violation');

        expect(storageDriver.deleteObject).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: TENANT_ID,
          }),
        );
      });
    });

    describe('getAssetContent (API #13)', () => {
      it('returns weak ETag and stream for active asset', async () => {
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        const dummyStream = Readable.from(['image-stream-chunk']);
        storageDriver.getObject.mockResolvedValueOnce({
          stream: dummyStream,
          contentLength: 2048,
          mimeType: 'image/png',
        });

        const result = await service.getAssetContent(mockContext, ASSET_ID_LIGHT);

        expect(result.isNotModified).toBe(false);
        expect(result.mimeType).toBe('image/png');
        expect(result.contentLength).toBe(2048);
        expect(result.etag).toBe(`W/"${mockAssetRow.sha256_checksum}"`);
        expect(result.stream).toBeDefined();
      });

      it('evaluates If-None-Match conditional request and returns isNotModified: true', async () => {
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        const matchingEtag = `W/"${mockAssetRow.sha256_checksum}"`;

        const result = await service.getAssetContent(mockContext, ASSET_ID_LIGHT, matchingEtag);

        expect(result.isNotModified).toBe(true);
        expect(result.stream).toBeNull();
        expect(storageDriver.getObject).not.toHaveBeenCalled();
      });

      it('throws NotFoundException if asset is marked DELETED', async () => {
        repo.getAssetById.mockResolvedValueOnce({
          ...mockAssetRow,
          status: 'DELETED',
        });

        await expect(service.getAssetContent(mockContext, ASSET_ID_LIGHT)).rejects.toThrow(
          NotFoundException,
        );
      });

      it('throws NotFoundException if asset is not found', async () => {
        repo.getAssetById.mockResolvedValueOnce(null);

        await expect(service.getAssetContent(mockContext, 'missing-id')).rejects.toThrow(
          NotFoundException,
        );
      });
    });

    describe('deleteAsset (API #14)', () => {
      it('unlinks from settings, marks DELETED, emits audit event, and deletes physical storage', async () => {
        repo.getAssetById.mockResolvedValueOnce(mockAssetRow);
        repo.unlinkAssetFromSettings.mockResolvedValueOnce({
          unlinked: true,
          updatedSettings: mockBrandingRow,
        });

        const result = await service.deleteAsset(mockContext, ASSET_ID_LIGHT);

        expect(result.deleted).toBe(true);
        expect(result.assetId).toBe(ASSET_ID_LIGHT);
        expect(repo.unlinkAssetFromSettings).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          ASSET_ID_LIGHT,
          MEMBERSHIP_ID,
        );
        expect(repo.updateAssetStatus).toHaveBeenCalledWith(
          mockTx,
          TENANT_ID,
          ASSET_ID_LIGHT,
          'DELETED',
        );
        expect(auditService.recordTenantEvent).toHaveBeenCalledWith(
          mockTx,
          mockContext,
          expect.objectContaining({
            eventType: 'TENANT_BRANDING_ASSET_DELETED',
            resourceType: 'BRANDING',
            resourceId: ASSET_ID_LIGHT,
          }),
        );
        expect(redis.deleteTenantKey).toHaveBeenCalledWith(TENANT_ID, 'branding', 'active');
        expect(storageDriver.deleteObject).toHaveBeenCalledWith({
          storageKey: mockAssetRow.storage_key,
          tenantId: TENANT_ID,
        });
      });

      it('throws NotFoundException if asset is already DELETED', async () => {
        repo.getAssetById.mockResolvedValueOnce({
          ...mockAssetRow,
          status: 'DELETED',
        });

        await expect(service.deleteAsset(mockContext, ASSET_ID_LIGHT)).rejects.toThrow(
          NotFoundException,
        );
      });
    });
  });

  // =========================================================================
  // 3. Organization Branding Controller Endpoint Tests
  // =========================================================================
  describe('3. OrganizationBrandingController Endpoint Wiring', () => {
    let controller: OrganizationBrandingController;
    let service: jest.Mocked<OrganizationBrandingService>;

    const mockReq = {
      tenantContext: mockContext,
    } as unknown as RequestWithVerifiedTenant;

    beforeEach(() => {
      service = {
        getBranding: jest.fn(),
        updateBranding: jest.fn(),
        uploadAsset: jest.fn(),
        getAssetContent: jest.fn(),
        deleteAsset: jest.fn(),
      } as unknown as jest.Mocked<OrganizationBrandingService>;

      controller = new OrganizationBrandingController(service);
    });

    it('rejects unverified requests with UnauthorizedException in all endpoints', async () => {
      const emptyReq = { tenantContext: undefined } as unknown as RequestWithVerifiedTenant;

      await expect(controller.getBranding(emptyReq)).rejects.toThrow(UnauthorizedException);
      await expect(controller.updateBranding({} as UpdateTenantBrandingDto, emptyReq)).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(
        controller.uploadAsset(
          { buffer: Buffer.from('x'), originalname: 'x' } as Express.Multer.File,
          { assetKind: 'LOGO_LIGHT' },
          undefined,
          emptyReq,
        ),
      ).rejects.toThrow(UnauthorizedException);
      await expect(
        controller.deleteAsset({ assetId: ASSET_ID_LIGHT }, emptyReq),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('GET /branding delegates to service.getBranding', async () => {
      const payload: TenantBrandingSettingsPayload = {
        tenantId: TENANT_ID,
        brandDisplayName: 'Acme',
        tagline: null,
        primaryColorHex: '#2563EB',
        accentColorHex: '#0F172A',
        themeMode: 'LIGHT',
        logoLight: null,
        logoDark: null,
        favicon: null,
        supportEmail: null,
        supportUrl: null,
        emailFooterText: null,
        version: 1,
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      };
      service.getBranding.mockResolvedValueOnce(payload);

      const res = await controller.getBranding(mockReq);
      expect(res).toBe(payload);
      expect(service.getBranding).toHaveBeenCalledWith(mockContext);
    });

    it('PUT /branding delegates to service.updateBranding', async () => {
      const dto = { primaryColorHex: '#123456', expectedVersion: 1 } as UpdateTenantBrandingDto;
      service.updateBranding.mockResolvedValueOnce({} as TenantBrandingSettingsPayload);

      await controller.updateBranding(dto, mockReq);
      expect(service.updateBranding).toHaveBeenCalledWith(mockContext, dto);
    });

    it('POST /branding/assets rejects request without file', async () => {
      await expect(
        controller.uploadAsset(
          undefined as unknown as Express.Multer.File,
          { assetKind: 'LOGO_LIGHT' },
          undefined,
          mockReq,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('POST /branding/assets rejects request with invalid assetKind', async () => {
      await expect(
        controller.uploadAsset(
          { buffer: Buffer.from('123'), originalname: 'a.png' } as Express.Multer.File,
          { assetKind: 'INVALID' as unknown as 'LOGO_LIGHT' },
          undefined,
          mockReq,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('GET /branding/assets/:id/content sets caching headers and streams response', async () => {
      const dummyStream = Readable.from(['chunk-data']);
      const pipeSpy = jest
        .spyOn(dummyStream, 'pipe')
        .mockImplementation(() => dummyStream as unknown as Response);

      service.getAssetContent.mockResolvedValueOnce({
        stream: dummyStream,
        mimeType: 'image/png',
        contentLength: 1024,
        etag: 'W/"checksum"',
        isNotModified: false,
      });

      const mockRes = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        end: jest.fn(),
      } as unknown as Response;

      await controller.getAssetContent({ assetId: ASSET_ID_LIGHT }, undefined, mockReq, mockRes);

      expect(mockRes.setHeader).toHaveBeenCalledWith('ETag', 'W/"checksum"');
      expect(mockRes.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-cache, must-revalidate',
      );
      expect(mockRes.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Length', '1024');
      expect(pipeSpy).toHaveBeenCalledWith(mockRes);
    });

    it('GET /branding/assets/:id/content responds with 304 when isNotModified: true', async () => {
      service.getAssetContent.mockResolvedValueOnce({
        stream: null,
        mimeType: 'image/png',
        contentLength: 1024,
        etag: 'W/"checksum"',
        isNotModified: true,
      });

      const mockRes = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        end: jest.fn(),
      } as unknown as Response;

      await controller.getAssetContent(
        { assetId: ASSET_ID_LIGHT },
        'W/"checksum"',
        mockReq,
        mockRes,
      );

      expect(mockRes.status).toHaveBeenCalledWith(304);
      expect(mockRes.end).toHaveBeenCalled();
    });

    it('DELETE /branding/assets/:id delegates to service.deleteAsset', async () => {
      const deleteResult: DeleteBrandingAssetResponsePayload = {
        deleted: true,
        assetId: ASSET_ID_LIGHT,
        assetKind: 'LOGO_LIGHT',
      };
      service.deleteAsset.mockResolvedValueOnce(deleteResult);

      const res = await controller.deleteAsset({ assetId: ASSET_ID_LIGHT }, mockReq);
      expect(res).toBe(deleteResult);
      expect(service.deleteAsset).toHaveBeenCalledWith(mockContext, ASSET_ID_LIGHT);
    });
  });
});
