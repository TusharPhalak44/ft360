import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  LeaveWorkspaceResponsePayload,
  TransferOwnershipResponsePayload,
  WorkspaceAdminSummary,
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import { TenantAdminGuard } from '../../common/tenant-admin.guard';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import { LeaveWorkspaceDto, TransferOwnershipDto } from './tenant-memberships.dto';
import { TenantMembershipsService } from './tenant-memberships.service';

@ApiTags('Workspace Admins & Ownership (Workspace Plane)')
@ApiBearerAuth()
@Controller('workspace')
export class WorkspaceOwnershipController {
  constructor(private readonly tenantMembershipsService: TenantMembershipsService) {}

  @Post('members/me/leave')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard)
  @ApiOperation({ summary: 'Voluntarily leave the active workspace and unbind tenant sessions' })
  @ApiOkResponse({ description: 'Member voluntarily left the workspace' })
  async leaveWorkspace(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: LeaveWorkspaceDto,
  ): Promise<LeaveWorkspaceResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.leaveWorkspace(ctx, dto);
  }

  @Get('admins')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:admins:read')
  @ApiOperation({ summary: 'List active workspace administrators and ownership eligibility' })
  @ApiOkResponse({ description: 'Active workspace administrators retrieved successfully' })
  async listWorkspaceAdmins(
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<WorkspaceAdminSummary[]> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.listWorkspaceAdmins(ctx);
  }

  @Post('ownership/transfer')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:admins:manage')
  @ApiOperation({ summary: 'Atomically transfer Primary Ownership to an eligible internal admin' })
  @ApiOkResponse({ description: 'Primary ownership transferred successfully' })
  async transferOwnership(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: TransferOwnershipDto,
  ): Promise<TransferOwnershipResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.transferOwnership(ctx, dto, req);
  }
}
