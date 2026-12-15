import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { OverrideKind, VerifiedTenantContext } from '@ft360/shared-types';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { RequirePermissions } from '../../common/auth.decorators';
import { PlatformSuperAdminGuard } from '../../common/platform-super-admin.guard';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import {
  EntitlementOverrideService,
  type OverrideSummaryRecord,
} from '../../platform/entitlements/entitlement-override.service';
import {
  type SeatSummary,
  type UsageMeterSummary,
  UsageMeteringService,
} from '../../platform/entitlements/usage-metering.service';

class CreateOverrideDto {
  @IsIn(['ENABLE_MODULE', 'DISABLE_MODULE', 'SET_FEATURE', 'SET_SEAT_LIMIT', 'SET_QUOTA'])
  overrideKind!: OverrideKind;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  targetKey!: string;

  @IsObject()
  overrideValue!: Record<string, unknown>;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  expiresAt?: string | null;
}

class RecordUsageDto {
  @IsString()
  @IsNotEmpty()
  moduleKey!: string;

  @IsString()
  @IsNotEmpty()
  meterKey!: string;

  @IsString()
  @MinLength(4)
  @MaxLength(160)
  idempotencyKey!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  delta!: number;

  @IsOptional()
  @IsBoolean()
  allowOverage?: boolean;
}

function requireTenantCtx(req: RequestWithVerifiedTenant): VerifiedTenantContext {
  const ctx = req.tenantContext;
  if (!ctx) {
    throw new UnauthorizedException({
      code: 'MISSING_OR_INVALID_AUTH_SESSION',
      message: 'Verified active organization context is required.',
    });
  }
  return ctx;
}

@ApiTags('Workspace Entitlement Controls')
@ApiBearerAuth()
@Controller('workspace/entitlements')
export class WorkspaceEntitlementControlsController {
  constructor(
    private readonly overrideService: EntitlementOverrideService,
    private readonly usageService: UsageMeteringService,
  ) {}

  @Get('overrides')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:read')
  @ApiOperation({ summary: 'List workspace entitlement overrides' })
  async listOverrides(
    @Req() req: RequestWithVerifiedTenant,
    @Query('includeRevoked') includeRevoked?: string,
  ): Promise<OverrideSummaryRecord[]> {
    return this.overrideService.listOverrides(requireTenantCtx(req), includeRevoked === 'true');
  }

  @Post('overrides')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantMembershipGuard, PlatformSuperAdminGuard)
  @ApiOperation({ summary: 'Create an administrative entitlement override (Platform Super Admin)' })
  async createOverride(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: CreateOverrideDto,
  ): Promise<{ override: OverrideSummaryRecord; entitlementVersion: number }> {
    return this.overrideService.createOverride(requireTenantCtx(req), dto);
  }

  @Post('overrides/:overrideId/revoke')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, PlatformSuperAdminGuard)
  @ApiOperation({ summary: 'Revoke an administrative entitlement override (Platform Super Admin)' })
  async revokeOverride(
    @Req() req: RequestWithVerifiedTenant,
    @Param('overrideId', new ParseUUIDPipe()) overrideId: string,
  ): Promise<{ revoked: boolean; entitlementVersion: number }> {
    return this.overrideService.revokeOverride(requireTenantCtx(req), overrideId);
  }

  @Get('usage')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:read')
  @ApiOperation({ summary: 'Get workspace usage meter summaries' })
  async getUsageSummary(@Req() req: RequestWithVerifiedTenant): Promise<UsageMeterSummary[]> {
    return this.usageService.getUsageSummary(requireTenantCtx(req));
  }

  @Post('usage/record')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Record idempotent workspace usage delta' })
  async recordUsage(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: RecordUsageDto,
  ): Promise<{ recorded: boolean; usedAmount: number; limit: number | null }> {
    return this.usageService.recordUsage(requireTenantCtx(req), dto);
  }

  @Get('seats')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:read')
  @ApiOperation({ summary: 'Get workspace seat consumption and limit' })
  async getSeatSummary(@Req() req: RequestWithVerifiedTenant): Promise<SeatSummary> {
    return this.usageService.getSeatSummary(requireTenantCtx(req));
  }
}

