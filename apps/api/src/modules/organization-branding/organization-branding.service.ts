import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type {
  DeleteBrandingAssetResponsePayload,
  TenantBrandingAssetKind,
  TenantBrandingAssetPayload,
  TenantBrandingAssetSummary,
  TenantBrandingSettingsPayload,
  VerifiedTenantContext,
} from '@ft360/shared-types';
import { RedisService } from '../../cache/redis.service';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { TenantAuditService } from '../tenant-audit/tenant-audit.service';
import { ImageProcessingService } from './image-processing.service';
import type { UpdateTenantBrandingDto } from './organization-branding.dto';
import {
  OrganizationBrandingRepository,
  type JoinedBrandingSettingsRow,
  type TenantBrandingAssetRow,
  type TenantBrandingSettingsRow,
} from './organization-branding.repository';
import {
  STORAGE_DRIVER,
  type StorageDriver,
} from './storage/storage-driver.interface';
import { generateStorageKey } from './storage/storage-key.util';

const BRANDING_CACHE_NAMESPACE = 'branding';
const BRANDING_CACHE_KEY = 'active';
const BRANDING_CACHE_TTL_SECONDS = 300;

@Injectable()
export class OrganizationBrandingService {
  private readonly logger = new Logger(OrganizationBrandingService.name);

  constructor(
    private readonly repo: OrganizationBrandingRepository,
    private readonly txManager: TenantTransactionManager,
    private readonly auditService: TenantAuditService,
    private readonly redis: RedisService,
    private readonly imageProcessingService: ImageProcessingService,
    @Inject(STORAGE_DRIVER)
    private readonly storageDriver: StorageDriver,
  ) {}

  /**
   * API #10: Retrieves active branding theme and asset summaries (cache-aside via Redis).
   */
  async getBranding(ctx: VerifiedTenantContext): Promise<TenantBrandingSettingsPayload> {
    // 1. Redis Cache Lookup
    try {
      const cached = await this.redis.getTenantJson<TenantBrandingSettingsPayload>(
        ctx.tenantId,
        BRANDING_CACHE_NAMESPACE,
        BRANDING_CACHE_KEY,
      );
      if (cached) {
        return cached;
      }
    } catch (err) {
      this.logger.warn(
        `Redis cache get failed for branding tenant ${ctx.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // 2. Database Retrieval within Verified Tenant Transaction
    const payload = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const joined = await this.repo.getBrandingWithAssets(tx, ctx.tenantId);
      if (!joined) {
        // Return default settings for unconfigured organization
        return this.createDefaultBrandingPayload(ctx.tenantId);
      }
      return this.mapJoinedRowToPayload(joined);
    });

    // 3. Cache Populate
    try {
      await this.redis.setTenantJson(
        ctx.tenantId,
        BRANDING_CACHE_NAMESPACE,
        BRANDING_CACHE_KEY,
        payload,
        BRANDING_CACHE_TTL_SECONDS,
      );
    } catch (err) {
      this.logger.warn(
        `Redis cache set failed for branding tenant ${ctx.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    return payload;
  }

  /**
   * API #11: Updates branding settings with optimistic concurrency, asset validation,
   * lifecycle state transitions, and audit logging.
   */
  async updateBranding(
    ctx: VerifiedTenantContext,
    dto: UpdateTenantBrandingDto,
  ): Promise<TenantBrandingSettingsPayload> {
    const payload = await this.txManager.withVerifiedMemberTransaction(
      ctx,
      async (tx, verifiedMembershipId) => {
        const current = await this.repo.getRawSettings(tx, ctx.tenantId);

        // Optimistic concurrency check
        if (current) {
          if (current.version !== dto.expectedVersion) {
            throw new ConflictException({
              code: 'BRANDING_VERSION_CONFLICT',
              message:
                'Branding settings have been updated by another process. Please reload and retry.',
            });
          }
        } else {
          if (dto.expectedVersion !== 1) {
            throw new ConflictException({
              code: 'BRANDING_VERSION_CONFLICT',
              message:
                'Branding settings have not been initialized. Initial expectedVersion must be 1.',
            });
          }
        }

        // Validate and transition referenced assets
        await this.validateAndTransitionSlotAsset(
          tx,
          ctx.tenantId,
          dto.logoLightAssetId,
          'LOGO_LIGHT',
        );
        await this.validateAndTransitionSlotAsset(
          tx,
          ctx.tenantId,
          dto.logoDarkAssetId,
          'LOGO_DARK',
        );
        await this.validateAndTransitionSlotAsset(
          tx,
          ctx.tenantId,
          dto.faviconAssetId,
          'FAVICON',
        );

        // Transition replaced assets to SUPERSEDED
        if (current) {
          if (
            current.logo_light_asset_id &&
            current.logo_light_asset_id !== dto.logoLightAssetId
          ) {
            await this.repo.updateAssetStatus(
              tx,
              ctx.tenantId,
              current.logo_light_asset_id,
              'SUPERSEDED',
            );
          }
          if (
            current.logo_dark_asset_id &&
            current.logo_dark_asset_id !== dto.logoDarkAssetId
          ) {
            await this.repo.updateAssetStatus(
              tx,
              ctx.tenantId,
              current.logo_dark_asset_id,
              'SUPERSEDED',
            );
          }
          if (
            current.favicon_asset_id &&
            current.favicon_asset_id !== dto.faviconAssetId
          ) {
            await this.repo.updateAssetStatus(
              tx,
              ctx.tenantId,
              current.favicon_asset_id,
              'SUPERSEDED',
            );
          }
        }

        // Persist settings update or initial insertion
        let updated: TenantBrandingSettingsRow;
        if (current) {
          const res = await this.repo.updateBrandingSettings(
            tx,
            ctx.tenantId,
            dto.expectedVersion,
            dto,
            verifiedMembershipId,
          );
          if (!res) {
            throw new ConflictException({
              code: 'BRANDING_VERSION_CONFLICT',
              message:
                'Branding settings update collision. Please reload and retry.',
            });
          }
          updated = res;
        } else {
          try {
            updated = await this.repo.insertBrandingSettings(
              tx,
              ctx.tenantId,
              dto,
              verifiedMembershipId,
            );
          } catch (err: unknown) {
            const pgErr = err as { code?: string; constraint?: string; message?: string };
            // Specifically trap unique violation on pk_tenant_branding_settings (code 23505)
            // without masking unrelated unique constraint violations.
            if (
              pgErr.code === '23505' &&
              (pgErr.constraint === 'pk_tenant_branding_settings' ||
                pgErr.constraint?.includes('tenant_branding_settings') ||
                pgErr.message?.includes('pk_tenant_branding_settings') ||
                pgErr.message?.includes('tenant_branding_settings'))
            ) {
              throw new ConflictException({
                code: 'BRANDING_SETTINGS_ALREADY_INITIALIZED',
                message:
                  'Organization branding settings have already been initialized by another process. Please reload and retry.',
              });
            }
            throw err;
          }
        }

        // Compute before/after diff for audit ledger
        const beforeState: Record<string, unknown> = current
          ? {
              brandDisplayName: current.brand_display_name,
              tagline: current.tagline,
              primaryColorHex: current.primary_color_hex,
              accentColorHex: current.accent_color_hex,
              themeMode: current.theme_mode,
              logoLightAssetId: current.logo_light_asset_id,
              logoDarkAssetId: current.logo_dark_asset_id,
              faviconAssetId: current.favicon_asset_id,
              supportEmail: current.support_email,
              supportUrl: current.support_url,
              emailFooterText: current.email_footer_text,
            }
          : {};

        const afterState: Record<string, unknown> = {
          brandDisplayName: updated.brand_display_name,
          tagline: updated.tagline,
          primaryColorHex: updated.primary_color_hex,
          accentColorHex: updated.accent_color_hex,
          themeMode: updated.theme_mode,
          logoLightAssetId: updated.logo_light_asset_id,
          logoDarkAssetId: updated.logo_dark_asset_id,
          faviconAssetId: updated.favicon_asset_id,
          supportEmail: updated.support_email,
          supportUrl: updated.support_url,
          emailFooterText: updated.email_footer_text,
        };

        const diff = this.auditService.computeFieldDiff(beforeState, afterState);

        await this.auditService.recordTenantEvent(tx, ctx, {
          eventType: 'TENANT_BRANDING_UPDATED',
          resourceType: 'BRANDING',
          resourceId: ctx.tenantId,
          beforeState: diff.beforeState,
          afterState: diff.afterState,
          metadata: {
            changedFields: diff.changedFields,
            version: updated.version,
          },
        });

        // Fetch refreshed joined state
        const joined = await this.repo.getBrandingWithAssets(tx, ctx.tenantId);
        return this.mapJoinedRowToPayload(joined!);
      },
    );

    // Invalidate Redis cache post-commit
    try {
      await this.redis.deleteTenantKey(
        ctx.tenantId,
        BRANDING_CACHE_NAMESPACE,
        BRANDING_CACHE_KEY,
      );
    } catch (err) {
      this.logger.warn(
        `Redis cache invalidation failed for tenant ${ctx.tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    return payload;
  }

  /**
   * API #12: Ingests, sanitizes, and persists a branding raster asset with
   * transaction-scoped concurrent deduplication.
   */
  async uploadAsset(
    ctx: VerifiedTenantContext,
    file: { buffer: Buffer; originalname: string },
    assetKind: TenantBrandingAssetKind,
  ): Promise<TenantBrandingAssetPayload> {
    if (!file || !file.buffer) {
      throw new BadRequestException('Image file is required for upload.');
    }

    // 1. Process & Sanitize through Sharp pipeline (magic bytes, EXIF strip, re-encode, SHA-256)
    const processed = await this.imageProcessingService.processAndSanitizeImage({
      buffer: file.buffer,
      assetKind,
      originalFilename: file.originalname,
    });

    // 2. Transactional Deduplication & Storage Execution
    return this.txManager.withVerifiedMemberTransaction(
      ctx,
      async (tx, verifiedMembershipId) => {
        // Concurrency Guard: Transaction-scoped advisory lock on tenant + kind + sha256
        await this.repo.acquireDeduplicationLock(
          tx,
          ctx.tenantId,
          assetKind,
          processed.sha256Checksum,
        );

        // Check for existing matching asset under the advisory lock
        const existing = await this.repo.findAssetByChecksum(
          tx,
          ctx.tenantId,
          assetKind,
          processed.sha256Checksum,
        );

        if (existing) {
          if (existing.status === 'ACTIVE') {
            this.logger.log(
              `Deduplication match: reusing active asset ${existing.id} for tenant ${ctx.tenantId}`,
            );
            return this.mapAssetRowToPayload(existing);
          }

          if (existing.status === 'SUPERSEDED') {
            this.logger.log(
              `Deduplication match: reactivating superseded asset ${existing.id} for tenant ${ctx.tenantId}`,
            );
            const reactivated = await this.repo.updateAssetStatus(
              tx,
              ctx.tenantId,
              existing.id,
              'ACTIVE',
            );
            return this.mapAssetRowToPayload(reactivated!);
          }
          // If status === 'DELETED', do not reuse; proceed with fresh insertion.
        }

        // New asset creation
        const assetId = randomUUID();
        const storageKey = generateStorageKey(
          ctx.tenantId,
          assetKind,
          assetId,
          processed.extension,
        );

        // 3. Write object to private storage driver
        await this.storageDriver.putObject({
          storageKey,
          buffer: processed.sanitizedBuffer,
          mimeType: processed.mimeType,
          tenantId: ctx.tenantId,
          sha256Checksum: processed.sha256Checksum,
        });

        // 4. Insert database record with compensating cleanup on failure
        let inserted: TenantBrandingAssetRow;
        try {
          inserted = await this.repo.insertAsset(tx, {
            id: assetId,
            tenantId: ctx.tenantId,
            assetKind,
            storageKey,
            originalFilename: processed.originalFilename,
            mimeType: processed.mimeType,
            byteSize: processed.byteSize,
            sha256Checksum: processed.sha256Checksum,
            widthPx: processed.widthPx,
            heightPx: processed.heightPx,
            membershipId: verifiedMembershipId,
          });
        } catch (dbErr) {
          // Compensating storage cleanup if database transaction fails
          try {
            await this.storageDriver.deleteObject({
              storageKey,
              tenantId: ctx.tenantId,
            });
          } catch (storageErr) {
            this.logger.error(
              `Compensating storage cleanup failed for ${storageKey}: ${
                storageErr instanceof Error ? storageErr.message : String(storageErr)
              }`,
            );
          }
          throw dbErr;
        }

        // 5. Emit audit event
        await this.auditService.recordTenantEvent(tx, ctx, {
          eventType: 'TENANT_BRANDING_ASSET_UPLOADED',
          resourceType: 'BRANDING',
          resourceId: inserted.id,
          metadata: {
            assetKind: inserted.asset_kind,
            mimeType: inserted.mime_type,
            byteSize: inserted.byte_size,
            sha256Checksum: inserted.sha256_checksum,
            widthPx: inserted.width_px,
            heightPx: inserted.height_px,
          },
        });

        return this.mapAssetRowToPayload(inserted);
      },
    );
  }

  /**
   * API #13: Streams binary image content with weak ETag verification and 304 handling.
   */
  async getAssetContent(
    ctx: VerifiedTenantContext,
    assetId: string,
    ifNoneMatch?: string,
  ): Promise<{
    stream: Readable | null;
    mimeType: string;
    contentLength: number;
    etag: string;
    isNotModified: boolean;
  }> {
    // Retrieve asset row in tenant-scoped transaction
    const asset = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      return this.repo.getAssetById(tx, ctx.tenantId, assetId);
    });

    if (!asset || asset.status === 'DELETED') {
      throw new NotFoundException({
        code: 'ASSET_NOT_FOUND',
        message: 'Branding asset not found or has been deleted.',
      });
    }

    const weakEtag = `W/"${asset.sha256_checksum}"`;

    // Conditional GET / If-None-Match Check
    if (
      ifNoneMatch &&
      (ifNoneMatch === weakEtag ||
        ifNoneMatch === asset.sha256_checksum ||
        ifNoneMatch.replace(/^W\//, '') === `"${asset.sha256_checksum}"`)
    ) {
      return {
        stream: null,
        mimeType: asset.mime_type,
        contentLength: asset.byte_size,
        etag: weakEtag,
        isNotModified: true,
      };
    }

    // Stream binary content from storage driver
    const objectStream = await this.storageDriver.getObject({
      storageKey: asset.storage_key,
      tenantId: ctx.tenantId,
    });

    if (!objectStream) {
      throw new NotFoundException({
        code: 'ASSET_CONTENT_NOT_FOUND',
        message: 'Binary content for this asset could not be located in storage.',
      });
    }

    return {
      stream: objectStream.stream,
      mimeType: asset.mime_type,
      contentLength: asset.byte_size,
      etag: weakEtag,
      isNotModified: false,
    };
  }

  /**
   * API #14: Unlinks asset from branding settings, transitions status to DELETED,
   * and executes post-commit storage deletion.
   */
  async deleteAsset(
    ctx: VerifiedTenantContext,
    assetId: string,
  ): Promise<DeleteBrandingAssetResponsePayload> {
    const result = await this.txManager.withVerifiedMemberTransaction(
      ctx,
      async (tx, verifiedMembershipId) => {
        const asset = await this.repo.getAssetById(tx, ctx.tenantId, assetId);
        if (!asset || asset.status === 'DELETED') {
          throw new NotFoundException({
            code: 'ASSET_NOT_FOUND',
            message: 'Branding asset not found or already deleted.',
          });
        }

        // Unlink from settings if referenced
        const { unlinked } = await this.repo.unlinkAssetFromSettings(
          tx,
          ctx.tenantId,
          assetId,
          verifiedMembershipId,
        );

        // Transition asset status to DELETED
        await this.repo.updateAssetStatus(tx, ctx.tenantId, assetId, 'DELETED');

        // Emit audit event
        await this.auditService.recordTenantEvent(tx, ctx, {
          eventType: 'TENANT_BRANDING_ASSET_DELETED',
          resourceType: 'BRANDING',
          resourceId: assetId,
          metadata: {
            assetKind: asset.asset_kind,
            unlinkedFromSettings: unlinked,
          },
        });

        return {
          deleted: true as const,
          assetId: asset.id,
          assetKind: asset.asset_kind,
          storageKey: asset.storage_key,
          unlinked,
        };
      },
    );

    // If settings were unlinked, invalidate branding settings cache
    if (result.unlinked) {
      try {
        await this.redis.deleteTenantKey(
          ctx.tenantId,
          BRANDING_CACHE_NAMESPACE,
          BRANDING_CACHE_KEY,
        );
      } catch (err) {
        this.logger.warn(
          `Redis cache invalidation failed after asset unlink for tenant ${ctx.tenantId}: ${err}`,
        );
      }
    }

    // Post-commit physical storage cleanup
    try {
      await this.storageDriver.deleteObject({
        storageKey: result.storageKey,
        tenantId: ctx.tenantId,
      });
    } catch (storageErr) {
      this.logger.warn(
        `Post-commit physical storage deletion failed for ${result.storageKey}: ${storageErr}`,
      );
    }

    return {
      deleted: true,
      assetId: result.assetId,
      assetKind: result.assetKind,
    };
  }

  // ===========================================================================
  // Internal Helpers & Mappers
  // ===========================================================================

  private async validateAndTransitionSlotAsset(
    tx: Parameters<Parameters<TenantTransactionManager['withVerifiedMemberTransaction']>[1]>[0],
    tenantId: string,
    assetId: string | null | undefined,
    expectedKind: TenantBrandingAssetKind,
  ): Promise<void> {
    if (!assetId) {
      return;
    }

    const asset = await this.repo.getAssetById(tx, tenantId, assetId);
    if (!asset) {
      throw new BadRequestException(
        `Referenced ${expectedKind} asset "${assetId}" was not found in this organization.`,
      );
    }

    if (asset.asset_kind !== expectedKind) {
      throw new BadRequestException(
        `Asset "${assetId}" is of kind ${asset.asset_kind}, but was assigned to slot ${expectedKind}.`,
      );
    }

    if (asset.status === 'DELETED') {
      throw new BadRequestException(
        `Cannot assign deleted asset "${assetId}" to slot ${expectedKind}.`,
      );
    }

    if (asset.status === 'SUPERSEDED') {
      // Re-selecting a superseded asset reactivates it to ACTIVE
      await this.repo.updateAssetStatus(tx, tenantId, asset.id, 'ACTIVE');
    }
  }

  private mapJoinedRowToPayload(
    row: JoinedBrandingSettingsRow,
  ): TenantBrandingSettingsPayload {
    return {
      tenantId: row.tenant_id,
      brandDisplayName: row.brand_display_name,
      tagline: row.tagline,
      primaryColorHex: row.primary_color_hex,
      accentColorHex: row.accent_color_hex,
      themeMode: row.theme_mode,
      logoLight: row.ll_id ? this.mapLightLogoSummary(row) : null,
      logoDark: row.ld_id ? this.mapDarkLogoSummary(row) : null,
      favicon: row.fav_id ? this.mapFaviconSummary(row) : null,
      supportEmail: row.support_email,
      supportUrl: row.support_url,
      emailFooterText: row.email_footer_text,
      version: row.version,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    };
  }

  private mapAssetRowToPayload(row: TenantBrandingAssetRow): TenantBrandingAssetPayload {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      assetKind: row.asset_kind,
      originalFilename: row.original_filename,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      sha256Checksum: row.sha256_checksum,
      widthPx: row.width_px,
      heightPx: row.height_px,
      contentUrl: `/api/v1/workspace/branding/assets/${row.id}/content`,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
    };
  }

  private mapLightLogoSummary(
    row: JoinedBrandingSettingsRow,
  ): TenantBrandingAssetSummary {
    return {
      id: row.ll_id!,
      assetKind: row.ll_asset_kind!,
      originalFilename: row.ll_original_filename!,
      mimeType: row.ll_mime_type!,
      byteSize: row.ll_byte_size!,
      sha256Checksum: row.ll_sha256_checksum!,
      widthPx: row.ll_width_px!,
      heightPx: row.ll_height_px!,
      contentUrl: `/api/v1/workspace/branding/assets/${row.ll_id}/content`,
      createdAt:
        row.ll_created_at instanceof Date
          ? row.ll_created_at.toISOString()
          : String(row.ll_created_at),
    };
  }

  private mapDarkLogoSummary(
    row: JoinedBrandingSettingsRow,
  ): TenantBrandingAssetSummary {
    return {
      id: row.ld_id!,
      assetKind: row.ld_asset_kind!,
      originalFilename: row.ld_original_filename!,
      mimeType: row.ld_mime_type!,
      byteSize: row.ld_byte_size!,
      sha256Checksum: row.ld_sha256_checksum!,
      widthPx: row.ld_width_px!,
      heightPx: row.ld_height_px!,
      contentUrl: `/api/v1/workspace/branding/assets/${row.ld_id}/content`,
      createdAt:
        row.ld_created_at instanceof Date
          ? row.ld_created_at.toISOString()
          : String(row.ld_created_at),
    };
  }

  private mapFaviconSummary(
    row: JoinedBrandingSettingsRow,
  ): TenantBrandingAssetSummary {
    return {
      id: row.fav_id!,
      assetKind: row.fav_asset_kind!,
      originalFilename: row.fav_original_filename!,
      mimeType: row.fav_mime_type!,
      byteSize: row.fav_byte_size!,
      sha256Checksum: row.fav_sha256_checksum!,
      widthPx: row.fav_width_px!,
      heightPx: row.fav_height_px!,
      contentUrl: `/api/v1/workspace/branding/assets/${row.fav_id}/content`,
      createdAt:
        row.fav_created_at instanceof Date
          ? row.fav_created_at.toISOString()
          : String(row.fav_created_at),
    };
  }

  private createDefaultBrandingPayload(tenantId: string): TenantBrandingSettingsPayload {
    const now = new Date().toISOString();
    return {
      tenantId,
      brandDisplayName: null,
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
      createdAt: now,
      updatedAt: now,
    };
  }
}
