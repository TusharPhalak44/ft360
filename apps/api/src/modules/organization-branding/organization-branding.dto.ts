import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  IsUrl,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import type {
  TenantBrandingAssetKind,
  TenantBrandingThemeMode,
  UpdateTenantBrandingPayload,
} from '@ft360/shared-types';

export const VALID_BRANDING_THEME_MODES: TenantBrandingThemeMode[] = ['LIGHT', 'DARK', 'SYSTEM'];

export const VALID_BRANDING_ASSET_KINDS: TenantBrandingAssetKind[] = [
  'LOGO_LIGHT',
  'LOGO_DARK',
  'FAVICON',
];

export class UpdateTenantBrandingDto implements UpdateTenantBrandingPayload {
  @ApiPropertyOptional({
    description: 'Display name for organization branding',
    maxLength: 120,
    example: 'Acme Corporation',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value,
  )
  brandDisplayName?: string | null;

  @ApiPropertyOptional({
    description: 'Short organization slogan or tagline',
    maxLength: 255,
    example: 'Accelerating funnel growth across every channel',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value,
  )
  tagline?: string | null;

  @ApiProperty({
    description: 'Primary brand color hex code (#RRGGBB)',
    example: '#2563EB',
  })
  @IsString()
  @Matches(/^#[0-9A-Fa-f]{6}$/, {
    message: 'primaryColorHex must be a 6-character hex color code (e.g. #2563EB)',
  })
  primaryColorHex!: string;

  @ApiProperty({
    description: 'Accent brand color hex code (#RRGGBB)',
    example: '#0F172A',
  })
  @IsString()
  @Matches(/^#[0-9A-Fa-f]{6}$/, {
    message: 'accentColorHex must be a 6-character hex color code (e.g. #0F172A)',
  })
  accentColorHex!: string;

  @ApiProperty({
    description: 'Brand theme mode',
    enum: VALID_BRANDING_THEME_MODES,
    example: 'LIGHT',
  })
  @IsIn(VALID_BRANDING_THEME_MODES, {
    message: 'themeMode must be LIGHT, DARK, or SYSTEM',
  })
  themeMode!: TenantBrandingThemeMode;

  @ApiPropertyOptional({
    description: 'Active light logo asset UUID (nullable to remove)',
    example: '0193630c-5678-7456-9456-abcdef012345',
  })
  @IsOptional()
  @IsUUID(undefined, { message: 'logoLightAssetId must be a valid UUID' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  logoLightAssetId?: string | null;

  @ApiPropertyOptional({
    description: 'Active dark logo asset UUID (nullable to remove)',
    example: '0193630c-5678-7456-9456-abcdef012346',
  })
  @IsOptional()
  @IsUUID(undefined, { message: 'logoDarkAssetId must be a valid UUID' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  logoDarkAssetId?: string | null;

  @ApiPropertyOptional({
    description: 'Active favicon asset UUID (nullable to remove)',
    example: '0193630c-5678-7456-9456-abcdef012347',
  })
  @IsOptional()
  @IsUUID(undefined, { message: 'faviconAssetId must be a valid UUID' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  faviconAssetId?: string | null;

  @ApiPropertyOptional({
    description: 'Customer-facing brand support email address',
    example: 'support@acme.com',
  })
  @IsOptional()
  @IsEmail({}, { message: 'supportEmail must be a valid email address' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (value.trim() === '' ? null : value.trim().toLowerCase()) : value,
  )
  supportEmail?: string | null;

  @ApiPropertyOptional({
    description: 'Customer-facing brand support URL',
    example: 'https://help.acme.com',
  })
  @IsOptional()
  @IsUrl(
    { require_tld: true, require_protocol: true, protocols: ['http', 'https'] },
    { message: 'supportUrl must be a valid HTTP or HTTPS URL' },
  )
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value,
  )
  supportUrl?: string | null;

  @ApiPropertyOptional({
    description: 'Plaintext signature or footer appended to transactional customer emails',
    maxLength: 300,
    example: 'Acme Corp — 123 Innovation Way, Suite 400',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value,
  )
  emailFooterText?: string | null;

  @ApiProperty({
    description: 'Expected branding settings version for optimistic concurrency control',
    example: 1,
    minimum: 1,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion!: number;
}

export class UploadBrandingAssetParamDto {
  @ApiProperty({
    description: 'Target branding asset kind',
    enum: VALID_BRANDING_ASSET_KINDS,
    example: 'LOGO_LIGHT',
  })
  @IsIn(VALID_BRANDING_ASSET_KINDS, {
    message: 'assetKind must be LOGO_LIGHT, LOGO_DARK, or FAVICON',
  })
  assetKind!: TenantBrandingAssetKind;
}

export class BrandingAssetParamDto {
  @ApiProperty({
    description: 'Target asset UUID',
    example: '0193630c-5678-7456-9456-abcdef012345',
  })
  @IsUUID(undefined, { message: 'assetId must be a valid UUID' })
  assetId!: string;
}
