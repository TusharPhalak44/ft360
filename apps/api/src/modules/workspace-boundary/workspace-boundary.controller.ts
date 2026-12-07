import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  AuthAuditLogEntry,
  WorkspaceBoundaryContextPayload,
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import type { RequestWithAuthSession } from '../../common/jwt-auth.guard';
import { TenantAdminGuard } from '../../common/tenant-admin.guard';
import { TenantMembershipGuard } from '../../common/tenant-membership.guard';
import {
  WorkspaceBoundaryService,
  type WorkspaceRbacPosturePayload,
} from './workspace-boundary.service';

@ApiTags('Workspace Boundary (Tenant Plane)')
@Controller('workspace')
export class WorkspaceBoundaryController {
  constructor(private readonly workspaceBoundaryService: WorkspaceBoundaryService) {}

  @UseGuards(TenantMembershipGuard)
  @Get('context')
  @ApiOperation({
    summary: 'Verify authenticated tenant membership boundary and retrieve active workspace context',
  })
  async getWorkspaceContext(
    @Req() req: RequestWithAuthSession,
  ): Promise<WorkspaceBoundaryContextPayload> {
    return this.workspaceBoundaryService.getWorkspaceContext(req.tenantContext!);
  }

  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @Get('admin/auth-logs')
  @ApiOperation({
    summary: 'Tenant Admin boundary: view tenant-isolated authentication & authorization audit logs',
  })
  async listTenantAuthLogs(
    @Req() req: RequestWithAuthSession,
    @Query('limit') limitRaw?: string,
  ): Promise<AuthAuditLogEntry[]> {
    return this.workspaceBoundaryService.listTenantAuthLogs(req.tenantContext!, limitRaw);
  }

  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('rbac:roles:manage')
  @Get('admin/rbac-posture')
  @ApiOperation({
    summary: 'Tenant Admin explicit permission boundary (`rbac:roles:manage`)',
  })
  async getRbacPosture(
    @Req() req: RequestWithAuthSession,
  ): Promise<WorkspaceRbacPosturePayload> {
    return this.workspaceBoundaryService.getRbacPosture(req.tenantContext!);
  }
}
