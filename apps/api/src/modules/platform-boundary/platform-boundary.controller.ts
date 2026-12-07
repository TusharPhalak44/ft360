import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthAuditLogEntry, PlatformAuthOverviewPayload } from '@ft360/shared-types';
import type { RequestWithAuthSession } from '../../common/jwt-auth.guard';
import { PlatformSuperAdminGuard } from '../../common/platform-super-admin.guard';
import { PlatformBoundaryService } from './platform-boundary.service';

@ApiTags('Platform Control Plane (Super Admin Only)')
@UseGuards(PlatformSuperAdminGuard)
@Controller('platform')
export class PlatformBoundaryController {
  constructor(private readonly platformBoundaryService: PlatformBoundaryService) {}

  @Get('auth/overview')
  @ApiOperation({
    summary: 'Platform Super Admin control-plane boundary overview',
  })
  async getOverview(
    @Req() req: RequestWithAuthSession,
  ): Promise<PlatformAuthOverviewPayload> {
    return this.platformBoundaryService.getOverview(req.authSession!.userId);
  }

  @Get('audit/auth-logs')
  @ApiOperation({
    summary: 'Platform Super Admin boundary: view global & cross-plane authentication audit logs',
  })
  async listPlatformAuthLogs(
    @Req() req: RequestWithAuthSession,
    @Query('limit') limitRaw?: string,
  ): Promise<AuthAuditLogEntry[]> {
    return this.platformBoundaryService.listPlatformAuthLogs(
      req.authSession!.userId,
      limitRaw,
    );
  }
}
