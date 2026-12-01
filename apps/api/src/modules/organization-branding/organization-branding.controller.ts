import type { Response } from 'express';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiResponse,
  ApiTags,
  ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import type {
  DeleteBrandingAssetResponsePayload,
  TenantBrandingAssetKind,
  TenantBrandingAssetPayload,
  TenantBrandingSettingsPayload,
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import { TenantAdminGuard } from '../../common/tenant-admin.guard';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import {
  BrandingAssetParamDto,
  UpdateTenantBrandingDto,
  UploadBrandingAssetParamDto,
} from './organization-branding.dto';
import { OrganizationBrandingService } from './organization-branding.service';

@ApiTags('Organization Branding (Workspace Plane)')
@ApiBearerAuth()
@Controller('workspace/branding')
export class OrganizationBrandingController {
  constructor(private readonly brandingService: OrganizationBrandingService) {}

  /**
   * Endpoint #10: Retrieves active branding theme and asset summaries.
   */
  @Get('')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:branding:read')
  @ApiOperation({
    summary: 'Get organization branding theme and asset summaries',
    description:
      'Retrieves display name, tagline, colors, theme mode, support links, and active logo/favicon asset summaries. Served with Redis cache-aside.',
  })
  @ApiOkResponse({
    description: 'Organization branding retrieved successfully.',
  })
  async getBranding(
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<TenantBrandingSettingsPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.brandingService.getBranding(ctx);
  }

  /**
   * Endpoint #11: Updates branding settings with optimistic concurrency and asset assignment.
   */
  @Put('')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:branding:manage')
  @ApiOperation({
    summary: 'Update organization branding theme and asset assignments',
    description:
      'Updates brand display name, tagline, primary/accent colors, theme mode, support contacts, and logo/favicon slots with optimistic concurrency control.',
  })
  @ApiOkResponse({
    description: 'Organization branding updated successfully.',
  })
  @ApiConflictResponse({
    description: 'Version conflict (expectedVersion does not match current state).',
  })
  async updateBranding(
    @Body() dto: UpdateTenantBrandingDto,
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<TenantBrandingSettingsPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.brandingService.updateBranding(ctx, dto);
  }

  /**
   * Endpoint #12: Uploads and sanitizes a raster branding asset (light logo, dark logo, or favicon).
   */
  @Post('assets')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:branding:manage')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: 2 * 1024 * 1024, // 2 MB strict multipart limit
        files: 1,
        fields: 2,
      },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Raster image binary and asset kind',
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        assetKind: {
          type: 'string',
          enum: ['LOGO_LIGHT', 'LOGO_DARK', 'FAVICON'],
        },
      },
      required: ['file', 'assetKind'],
    },
  })
  @ApiOperation({
    summary: 'Upload, sanitize, and persist a branding raster asset',
    description:
      'Accepts a PNG, JPEG, or WebP image. Validates magic bytes, strips all EXIF/GPS metadata, enforces decompression bomb bounds, deduplicates via SHA-256 advisory lock, and persists to private object storage.',
  })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Branding asset uploaded and validated successfully.',
  })
  @ApiPayloadTooLargeResponse({
    description: 'File size exceeds maximum allowed (2 MB for logos, 256 KB for favicons).',
  })
  @ApiUnsupportedMediaTypeResponse({
    description: 'File header does not match approved raster types (SVGs, PDFs, etc. rejected).',
  })
  async uploadAsset(
    @UploadedFile() file: Express.Multer.File,
    @Body() bodyDto: UploadBrandingAssetParamDto,
    @Query('assetKind') queryAssetKind: string | undefined,
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<TenantBrandingAssetPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }

    if (!file || !file.buffer) {
      throw new BadRequestException('A binary image file is required in the "file" field.');
    }

    const effectiveKind = (bodyDto?.assetKind || queryAssetKind) as
      | TenantBrandingAssetKind
      | undefined;

    if (
      !effectiveKind ||
      (effectiveKind !== 'LOGO_LIGHT' &&
        effectiveKind !== 'LOGO_DARK' &&
        effectiveKind !== 'FAVICON')
    ) {
      throw new BadRequestException(
        'assetKind is required and must be LOGO_LIGHT, LOGO_DARK, or FAVICON.',
      );
    }

    return this.brandingService.uploadAsset(
      ctx,
      {
        buffer: file.buffer,
        originalname: file.originalname,
      },
      effectiveKind,
    );
  }

  /**
   * Endpoint #13: Streams binary image content with weak ETag verification and 304 Not Modified.
   */
  @Get('assets/:assetId/content')
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:branding:read')
  @ApiOperation({
    summary: 'Stream branding asset content with caching headers and ETag',
    description:
      'Streams the private raster asset content with X-Content-Type-Options: nosniff, private revalidation caching, and 304 Not Modified support based on SHA-256 weak ETag.',
  })
  @ApiOkResponse({ description: 'Binary image stream.' })
  @ApiResponse({ status: HttpStatus.NOT_MODIFIED, description: 'Asset unchanged (ETag matched).' })
  @ApiNotFoundResponse({ description: 'Asset not found or marked deleted.' })
  async getAssetContent(
    @Param() paramDto: BrandingAssetParamDto,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Req() req: RequestWithVerifiedTenant,
    @Res() res: Response,
  ): Promise<void> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }

    const contentResult = await this.brandingService.getAssetContent(
      ctx,
      paramDto.assetId,
      ifNoneMatch,
    );

    // Set canonical security and caching headers
    res.setHeader('ETag', contentResult.etag);
    res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (contentResult.isNotModified) {
      res.status(HttpStatus.NOT_MODIFIED).end();
      return;
    }

    res.setHeader('Content-Type', contentResult.mimeType);
    res.setHeader('Content-Length', contentResult.contentLength.toString());
    res.status(HttpStatus.OK);

    contentResult.stream!.pipe(res);
  }

  /**
   * Endpoint #14: Soft-deletes a branding asset and unlinks it from branding settings.
   */
  @Delete('assets/:assetId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:branding:manage')
  @ApiOperation({
    summary: 'Delete branding asset and unlink from active theme',
    description:
      'Unlinks the asset from organization branding settings if currently assigned, transitions status to DELETED, and executes post-commit storage deletion.',
  })
  @ApiOkResponse({ description: 'Branding asset deleted successfully.' })
  @ApiNotFoundResponse({ description: 'Asset not found or already deleted.' })
  async deleteAsset(
    @Param() paramDto: BrandingAssetParamDto,
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<DeleteBrandingAssetResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }

    return this.brandingService.deleteAsset(ctx, paramDto.assetId);
  }
}
