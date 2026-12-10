import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type {
  TenantMemberDetailPayload,
  TenantMemberDirectoryPagePayload,
  TransitionMemberStatusResponsePayload,
  UpdateMemberMetadataResponsePayload,
  UpdateMemberRolesResponsePayload,
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import { TenantAdminGuard } from '../../common/tenant-admin.guard';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import {
  ListWorkspaceMembersQueryDto,
  ReplaceWorkspaceMemberRolesDto,
  TransitionMemberStatusDto,
  UpdateWorkspaceMemberMetadataDto,
} from './tenant-memberships.dto';
import { TenantMembershipsService } from './tenant-memberships.service';

@ApiTags('Tenant Memberships (Workspace Plane)')
@ApiBearerAuth()
@UseGuards(TenantMembershipGuard, TenantPermissionGuard)
@RequirePermissions('tenant:members:read')
@Controller('workspace/members')
export class TenantMembershipsController {
  constructor(private readonly tenantMembershipsService: TenantMembershipsService) {}

  @Get('')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'List workspace members in the active tenant directory',
    description:
      'Returns paginated workspace members via Migration 0010 security routine (`fn_tenant_list_workspace_members`), enforcing `tenant:members:read`, `allow_member_directory_view` privacy gating, and non-manager status/field isolation.',
  })
  @ApiOkResponse({
    description: 'Paginated workspace member directory retrieved successfully',
  })
  @ApiForbiddenResponse({
    description:
      'Insufficient permissions (`INSUFFICIENT_TENANT_PERMISSIONS`) or directory restricted to admins (`MEMBER_DIRECTORY_RESTRICTED`)',
  })
  async listWorkspaceMembers(
    @Req() req: RequestWithVerifiedTenant,
    @Query() query: ListWorkspaceMembersQueryDto,
  ): Promise<TenantMemberDirectoryPagePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.listWorkspaceMembers(ctx, query);
  }

  @Get(':membershipId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Retrieve single workspace member details in the active tenant',
    description:
      'Returns tenant-scoped member details via `fn_tenant_get_workspace_member_detail`, respecting `allow_member_directory_view` and hiding admin-only fields from non-managers.',
  })
  @ApiOkResponse({
    description: 'Workspace member detail retrieved successfully',
  })
  @ApiNotFoundResponse({
    description: 'Membership not found in active tenant (`MEMBERSHIP_NOT_FOUND`)',
  })
  async getWorkspaceMemberDetail(
    @Req() req: RequestWithVerifiedTenant,
    @Param('membershipId', new ParseUUIDPipe()) membershipId: string,
  ): Promise<TenantMemberDetailPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.getWorkspaceMemberDetail(ctx, membershipId);
  }

  @Patch(':membershipId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:members:manage')
  @ApiOperation({
    summary: 'Update workspace member metadata (jobTitle, employeeCode, membershipType)',
  })
  async updateWorkspaceMemberMetadata(
    @Req() req: RequestWithVerifiedTenant,
    @Param('membershipId', new ParseUUIDPipe()) membershipId: string,
    @Body() dto: UpdateWorkspaceMemberMetadataDto,
  ): Promise<UpdateMemberMetadataResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.updateMemberMetadata(ctx, membershipId, dto);
  }

  @Put(':membershipId/roles')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:roles:assign')
  @ApiOperation({
    summary: 'Atomically replace assigned roles for an active workspace member',
  })
  async replaceWorkspaceMemberRoles(
    @Req() req: RequestWithVerifiedTenant,
    @Param('membershipId', new ParseUUIDPipe()) membershipId: string,
    @Body() dto: ReplaceWorkspaceMemberRolesDto,
  ): Promise<UpdateMemberRolesResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.replaceMemberRoles(ctx, membershipId, dto, req);
  }

  @Post(':membershipId/status')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:members:manage')
  @ApiOperation({
    summary: 'Suspend, reactivate, or revoke a workspace membership and evict tenant sessions',
  })
  async transitionWorkspaceMemberStatus(
    @Req() req: RequestWithVerifiedTenant,
    @Param('membershipId', new ParseUUIDPipe()) membershipId: string,
    @Body() dto: TransitionMemberStatusDto,
  ): Promise<TransitionMemberStatusResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.tenantMembershipsService.transitionMemberStatus(ctx, membershipId, dto, req);
  }
}
