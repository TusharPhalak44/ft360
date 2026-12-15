import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsArray, IsEmail, IsIn, IsInt, IsOptional, IsString, Min, MinLength } from 'class-validator';
import type { RequestWithAuthSession } from '../../common/jwt-auth.guard';
import { PlatformSuperAdminGuard } from '../../common/platform-super-admin.guard';
import { PlatformTenantsService } from './platform-tenants.service';

class CreatePlatformTenantDto {
  @IsString()
  @MinLength(2)
  name!: string;

  @IsString()
  @MinLength(2)
  slug!: string;

  @IsString()
  @MinLength(2)
  adminName!: string;

  @IsEmail()
  adminEmail!: string;

  @IsOptional()
  @IsString()
  planCode?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  moduleKeys?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  trialDays?: number;
}

class UpdateTenantStatusDto {
  @IsIn(['ACTIVE', 'SUSPENDED'])
  status!: 'ACTIVE' | 'SUSPENDED';
}

@ApiTags('Platform Control Plane (Super Admin Only)')
@UseGuards(PlatformSuperAdminGuard)
@Controller('platform')
export class PlatformTenantsController {
  constructor(private readonly service: PlatformTenantsService) {}

  @Get('summary')
  @ApiOperation({ summary: 'Platform overview metrics' })
  async getSummary(@Req() req: RequestWithAuthSession) {
    return this.service.getPlatformSummary(req.authSession!.userId);
  }

  @Get('tenants')
  @ApiOperation({ summary: 'List all tenants' })
  async listTenants(
    @Req() req: RequestWithAuthSession,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    return this.service.listTenants(req.authSession!.userId, search, status);
  }

  @Post('tenants')
  @ApiOperation({ summary: 'Provision a new tenant, primary owner, and optional subscription' })
  async createTenant(@Req() req: RequestWithAuthSession, @Body() dto: CreatePlatformTenantDto) {
    return this.service.createTenant(req.authSession!.userId, dto);
  }

  @Post('tenants/:tenantId/status')
  @ApiOperation({ summary: 'Activate or suspend a tenant' })
  async updateTenantStatus(
    @Req() req: RequestWithAuthSession,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() dto: UpdateTenantStatusDto,
  ) {
    return this.service.updateTenantStatus(req.authSession!.userId, tenantId, dto.status);
  }

  @Get('users')
  @ApiOperation({ summary: 'List platform users' })
  async listUsers(@Req() req: RequestWithAuthSession) {
    return this.service.listUsers(req.authSession!.userId);
  }

  @Get('subscriptions')
  @ApiOperation({ summary: 'List platform-wide subscriptions' })
  async listSubscriptions(@Req() req: RequestWithAuthSession) {
    return this.service.listSubscriptions(req.authSession!.userId);
  }
}
