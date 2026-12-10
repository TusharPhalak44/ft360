import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  DeleteRoleResponsePayload,
  PermissionEntity,
  RoleDetailPayload,
  RoleEntity,
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import { TenantAdminGuard } from '../../common/tenant-admin.guard';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import { CreateRoleDto, UpdateRoleDto } from './roles.dto';
import { RolesService } from './roles.service';

@ApiTags('Workspace Roles & Permissions')
@ApiBearerAuth()
@Controller('workspace')
export class RolesController {
  constructor(private readonly rolesService: RolesService) {}

  @Get('permissions')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('rbac:roles:read')
  @ApiOperation({ summary: 'List assignable tenant and portal permissions' })
  @ApiOkResponse({ description: 'Assignable permissions retrieved successfully' })
  async listAssignablePermissions(
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<PermissionEntity[]> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.rolesService.listAssignablePermissions(ctx);
  }

  @Get('roles')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('rbac:roles:read')
  @ApiOperation({ summary: 'List roles in the active tenant' })
  async listRoles(@Req() req: RequestWithVerifiedTenant): Promise<RoleEntity[]> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.rolesService.listRoles(ctx);
  }

  @Get('roles/:roleId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('rbac:roles:read')
  @ApiOperation({ summary: 'Get role detail with permissions and usage counts' })
  async getRoleDetail(
    @Req() req: RequestWithVerifiedTenant,
    @Param('roleId', new ParseUUIDPipe()) roleId: string,
  ): Promise<RoleDetailPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.rolesService.getRoleDetail(ctx, roleId);
  }

  @Post('roles')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('rbac:roles:manage')
  @ApiOperation({ summary: 'Create a custom role in the active tenant' })
  async createCustomRole(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: CreateRoleDto,
  ): Promise<RoleDetailPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.rolesService.createCustomRole(ctx, dto);
  }

  @Patch('roles/:roleId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('rbac:roles:manage')
  @ApiOperation({ summary: 'Update a custom role definition and/or permissions' })
  async updateCustomRole(
    @Req() req: RequestWithVerifiedTenant,
    @Param('roleId', new ParseUUIDPipe()) roleId: string,
    @Body() dto: UpdateRoleDto,
  ): Promise<RoleDetailPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.rolesService.updateCustomRole(ctx, roleId, dto);
  }

  @Delete('roles/:roleId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('rbac:roles:manage')
  @ApiOperation({ summary: 'Delete an unused custom role in the active tenant' })
  async deleteCustomRole(
    @Req() req: RequestWithVerifiedTenant,
    @Param('roleId', new ParseUUIDPipe()) roleId: string,
  ): Promise<DeleteRoleResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.rolesService.deleteCustomRole(ctx, roleId);
  }
}
