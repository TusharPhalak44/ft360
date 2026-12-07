import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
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
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import { ListWorkspaceMembersQueryDto } from './tenant-memberships.dto';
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
}
