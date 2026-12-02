import { Injectable } from '@nestjs/common';
import type { QueryExecutor } from '../../database/database.types';
import type {
  TenantBrandingAssetKind,
  TenantBrandingAssetStatus,
  TenantBrandingThemeMode,
} from '@ft360/shared-types';

export interface TenantBrandingSettingsRow {
  tenant_id: string;
  brand_display_name: string | null;
  tagline: string | null;
  primary_color_hex: string;
  accent_color_hex: string;
  theme_mode: TenantBrandingThemeMode;
  logo_light_asset_id: string | null;
  logo_dark_asset_id: string | null;
  favicon_asset_id: string | null;
  support_email: string | null;
  support_url: string | null;
  email_footer_text: string | null;
  updated_by_membership_id: string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface JoinedBrandingSettingsRow extends TenantBrandingSettingsRow {
  // Light Logo
  ll_id: string | null;
  ll_asset_kind: TenantBrandingAssetKind | null;
  ll_original_filename: string | null;
  ll_mime_type: string | null;
  ll_byte_size: number | null;
  ll_sha256_checksum: string | null;
  ll_width_px: number | null;
  ll_height_px: number | null;
  ll_created_at: Date | string | null;
  // Dark Logo
  ld_id: string | null;
  ld_asset_kind: TenantBrandingAssetKind | null;
  ld_original_filename: string | null;
  ld_mime_type: string | null;
  ld_byte_size: number | null;
  ld_sha256_checksum: string | null;
  ld_width_px: number | null;
  ld_height_px: number | null;
  ld_created_at: Date | string | null;
  // Favicon
  fav_id: string | null;
  fav_asset_kind: TenantBrandingAssetKind | null;
  fav_original_filename: string | null;
  fav_mime_type: string | null;
  fav_byte_size: number | null;
  fav_sha256_checksum: string | null;
  fav_width_px: number | null;
  fav_height_px: number | null;
  fav_created_at: Date | string | null;
}

export interface TenantBrandingAssetRow {
  id: string;
  tenant_id: string;
  asset_kind: TenantBrandingAssetKind;
  storage_key: string;
  original_filename: string;
  mime_type: string;
  byte_size: number;
  sha256_checksum: string;
  width_px: number;
  height_px: number;
  metadata_stripped: boolean;
  status: TenantBrandingAssetStatus;
  uploaded_by_membership_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface UpdateBrandingSettingsParams {
  brandDisplayName?: string | null;
  tagline?: string | null;
  primaryColorHex: string;
  accentColorHex: string;
  themeMode: TenantBrandingThemeMode;
  logoLightAssetId?: string | null;
  logoDarkAssetId?: string | null;
  faviconAssetId?: string | null;
  supportEmail?: string | null;
  supportUrl?: string | null;
  emailFooterText?: string | null;
}

@Injectable()
export class OrganizationBrandingRepository {
  /**
   * Retrieves branding settings joined with active light logo, dark logo, and favicon asset summaries.
   */
  async getBrandingWithAssets(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<JoinedBrandingSettingsRow | null> {
    const res = await tx.query<JoinedBrandingSettingsRow>(
      `SELECT
         s.tenant_id,
         s.brand_display_name,
         s.tagline,
         s.primary_color_hex,
         s.accent_color_hex,
         s.theme_mode,
         s.logo_light_asset_id,
         s.logo_dark_asset_id,
         s.favicon_asset_id,
         s.support_email,
         s.support_url,
         s.email_footer_text,
         s.updated_by_membership_id,
         s.version,
         s.created_at,
         s.updated_at,
         -- Light Logo
         ll.id AS ll_id,
         ll.asset_kind AS ll_asset_kind,
         ll.original_filename AS ll_original_filename,
         ll.mime_type AS ll_mime_type,
         ll.byte_size AS ll_byte_size,
         ll.sha256_checksum AS ll_sha256_checksum,
         ll.width_px AS ll_width_px,
         ll.height_px AS ll_height_px,
         ll.created_at AS ll_created_at,
         -- Dark Logo
         ld.id AS ld_id,
         ld.asset_kind AS ld_asset_kind,
         ld.original_filename AS ld_original_filename,
         ld.mime_type AS ld_mime_type,
         ld.byte_size AS ld_byte_size,
         ld.sha256_checksum AS ld_sha256_checksum,
         ld.width_px AS ld_width_px,
         ld.height_px AS ld_height_px,
         ld.created_at AS ld_created_at,
         -- Favicon
         fav.id AS fav_id,
         fav.asset_kind AS fav_asset_kind,
         fav.original_filename AS fav_original_filename,
         fav.mime_type AS fav_mime_type,
         fav.byte_size AS fav_byte_size,
         fav.sha256_checksum AS fav_sha256_checksum,
         fav.width_px AS fav_width_px,
         fav.height_px AS fav_height_px,
         fav.created_at AS fav_created_at
       FROM public.tenant_branding_settings s
       LEFT JOIN public.tenant_branding_assets ll
         ON ll.tenant_id = s.tenant_id AND ll.id = s.logo_light_asset_id AND ll.status != 'DELETED'
       LEFT JOIN public.tenant_branding_assets ld
         ON ld.tenant_id = s.tenant_id AND ld.id = s.logo_dark_asset_id AND ld.status != 'DELETED'
       LEFT JOIN public.tenant_branding_assets fav
         ON fav.tenant_id = s.tenant_id AND fav.id = s.favicon_asset_id AND fav.status != 'DELETED'
       WHERE s.tenant_id = $1::uuid`,
      [tenantId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Retrieves raw branding settings for version checks and state diffs.
   */
  async getRawSettings(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<TenantBrandingSettingsRow | null> {
    const res = await tx.query<TenantBrandingSettingsRow>(
      `SELECT
         tenant_id,
         brand_display_name,
         tagline,
         primary_color_hex,
         accent_color_hex,
         theme_mode,
         logo_light_asset_id,
         logo_dark_asset_id,
         favicon_asset_id,
         support_email,
         support_url,
         email_footer_text,
         updated_by_membership_id,
         version,
         created_at,
         updated_at
       FROM public.tenant_branding_settings
       WHERE tenant_id = $1::uuid`,
      [tenantId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Creates initial tenant branding settings row (version 1).
   */
  async insertBrandingSettings(
    tx: QueryExecutor,
    tenantId: string,
    params: UpdateBrandingSettingsParams,
    membershipId: string | null,
  ): Promise<TenantBrandingSettingsRow> {
    const res = await tx.query<TenantBrandingSettingsRow>(
      `INSERT INTO public.tenant_branding_settings (
         tenant_id,
         brand_display_name,
         tagline,
         primary_color_hex,
         accent_color_hex,
         theme_mode,
         logo_light_asset_id,
         logo_dark_asset_id,
         favicon_asset_id,
         support_email,
         support_url,
         email_footer_text,
         updated_by_membership_id,
         version
       ) VALUES (
         $1::uuid,
         $2,
         $3,
         $4,
         $5,
         $6,
         $7::uuid,
         $8::uuid,
         $9::uuid,
         $10,
         $11,
         $12,
         $13::uuid,
         1
       )
       RETURNING *`,
      [
        tenantId,
        params.brandDisplayName ?? null,
        params.tagline ?? null,
        params.primaryColorHex,
        params.accentColorHex,
        params.themeMode,
        params.logoLightAssetId ?? null,
        params.logoDarkAssetId ?? null,
        params.faviconAssetId ?? null,
        params.supportEmail ?? null,
        params.supportUrl ?? null,
        params.emailFooterText ?? null,
        membershipId,
      ],
    );
    return res.rows[0];
  }

  /**
   * Updates tenant branding settings with optimistic concurrency version check.
   */
  async updateBrandingSettings(
    tx: QueryExecutor,
    tenantId: string,
    expectedVersion: number,
    params: UpdateBrandingSettingsParams,
    membershipId: string | null,
  ): Promise<TenantBrandingSettingsRow | null> {
    const res = await tx.query<TenantBrandingSettingsRow>(
      `UPDATE public.tenant_branding_settings
       SET
         brand_display_name = $3,
         tagline = $4,
         primary_color_hex = $5,
         accent_color_hex = $6,
         theme_mode = $7,
         logo_light_asset_id = $8::uuid,
         logo_dark_asset_id = $9::uuid,
         favicon_asset_id = $10::uuid,
         support_email = $11,
         support_url = $12,
         email_footer_text = $13,
         updated_by_membership_id = $14::uuid,
         version = version + 1
       WHERE tenant_id = $1::uuid AND version = $2::int
       RETURNING *`,
      [
        tenantId,
        expectedVersion,
        params.brandDisplayName ?? null,
        params.tagline ?? null,
        params.primaryColorHex,
        params.accentColorHex,
        params.themeMode,
        params.logoLightAssetId ?? null,
        params.logoDarkAssetId ?? null,
        params.faviconAssetId ?? null,
        params.supportEmail ?? null,
        params.supportUrl ?? null,
        params.emailFooterText ?? null,
        membershipId,
      ],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Acquires a transaction-scoped advisory lock for concurrent asset deduplication.
   * Locks the hash of tenantId and assetKind + checksum.
   */
  async acquireDeduplicationLock(
    tx: QueryExecutor,
    tenantId: string,
    assetKind: TenantBrandingAssetKind,
    sha256Checksum: string,
  ): Promise<void> {
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text || ':' || $3::text))`,
      [tenantId, assetKind, sha256Checksum],
    );
  }

  /**
   * Finds an existing asset by tenant, asset kind, and SHA-256 checksum.
   */
  async findAssetByChecksum(
    tx: QueryExecutor,
    tenantId: string,
    assetKind: TenantBrandingAssetKind,
    sha256Checksum: string,
  ): Promise<TenantBrandingAssetRow | null> {
    const res = await tx.query<TenantBrandingAssetRow>(
      `SELECT
         id,
         tenant_id,
         asset_kind,
         storage_key,
         original_filename,
         mime_type,
         byte_size,
         sha256_checksum,
         width_px,
         height_px,
         metadata_stripped,
         status,
         uploaded_by_membership_id,
         created_at,
         updated_at
       FROM public.tenant_branding_assets
       WHERE tenant_id = $1::uuid
         AND asset_kind = $2
         AND sha256_checksum = $3
       ORDER BY created_at DESC
       LIMIT 1`,
      [tenantId, assetKind, sha256Checksum],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Retrieves an asset by ID within the authenticated tenant.
   */
  async getAssetById(
    tx: QueryExecutor,
    tenantId: string,
    assetId: string,
  ): Promise<TenantBrandingAssetRow | null> {
    const res = await tx.query<TenantBrandingAssetRow>(
      `SELECT
         id,
         tenant_id,
         asset_kind,
         storage_key,
         original_filename,
         mime_type,
         byte_size,
         sha256_checksum,
         width_px,
         height_px,
         metadata_stripped,
         status,
         uploaded_by_membership_id,
         created_at,
         updated_at
       FROM public.tenant_branding_assets
       WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, assetId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Inserts a new tenant branding asset.
   */
  async insertAsset(
    tx: QueryExecutor,
    params: {
      id?: string;
      tenantId: string;
      assetKind: TenantBrandingAssetKind;
      storageKey: string;
      originalFilename: string;
      mimeType: string;
      byteSize: number;
      sha256Checksum: string;
      widthPx: number;
      heightPx: number;
      membershipId: string | null;
    },
  ): Promise<TenantBrandingAssetRow> {
    const res = await tx.query<TenantBrandingAssetRow>(
      `INSERT INTO public.tenant_branding_assets (
         id,
         tenant_id,
         asset_kind,
         storage_key,
         original_filename,
         mime_type,
         byte_size,
         sha256_checksum,
         width_px,
         height_px,
         metadata_stripped,
         status,
         uploaded_by_membership_id
       ) VALUES (
         COALESCE($1::uuid, uuidv7()),
         $2::uuid,
         $3,
         $4,
         $5,
         $6,
         $7,
         $8,
         $9,
         $10,
         TRUE,
         'ACTIVE',
         $11::uuid
       )
       RETURNING *`,
      [
        params.id ?? null,
        params.tenantId,
        params.assetKind,
        params.storageKey,
        params.originalFilename,
        params.mimeType,
        params.byteSize,
        params.sha256Checksum,
        params.widthPx,
        params.heightPx,
        params.membershipId,
      ],
    );
    return res.rows[0];
  }

  /**
   * Updates asset status (ACTIVE -> SUPERSEDED, ACTIVE/SUPERSEDED -> DELETED, etc.).
   */
  async updateAssetStatus(
    tx: QueryExecutor,
    tenantId: string,
    assetId: string,
    status: TenantBrandingAssetStatus,
  ): Promise<TenantBrandingAssetRow | null> {
    const res = await tx.query<TenantBrandingAssetRow>(
      `UPDATE public.tenant_branding_assets
       SET status = $3
       WHERE tenant_id = $1::uuid AND id = $2::uuid
       RETURNING *`,
      [tenantId, assetId, status],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Unlinks an asset reference from tenant_branding_settings if referenced.
   */
  async unlinkAssetFromSettings(
    tx: QueryExecutor,
    tenantId: string,
    assetId: string,
    membershipId: string | null,
  ): Promise<{ unlinked: boolean; updatedSettings: TenantBrandingSettingsRow | null }> {
    const res = await tx.query<TenantBrandingSettingsRow>(
      `UPDATE public.tenant_branding_settings
       SET
         logo_light_asset_id = CASE WHEN logo_light_asset_id = $2::uuid THEN NULL ELSE logo_light_asset_id END,
         logo_dark_asset_id = CASE WHEN logo_dark_asset_id = $2::uuid THEN NULL ELSE logo_dark_asset_id END,
         favicon_asset_id = CASE WHEN favicon_asset_id = $2::uuid THEN NULL ELSE favicon_asset_id END,
         updated_by_membership_id = $3::uuid,
         version = version + 1
       WHERE tenant_id = $1::uuid
         AND (logo_light_asset_id = $2::uuid OR logo_dark_asset_id = $2::uuid OR favicon_asset_id = $2::uuid)
       RETURNING *`,
      [tenantId, assetId, membershipId],
    );
    const updatedSettings = res.rows[0] ?? null;
    return {
      unlinked: Boolean(updatedSettings),
      updatedSettings,
    };
  }
}
