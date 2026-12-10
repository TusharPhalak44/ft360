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
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  ExpireStaleInvitationsResponsePayload,
  IssueInvitationResponsePayload,
  RevokeInvitationResponsePayload,
  TenantInvitationDetailPayload,
  TenantInvitationPagePayload,
} from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import { TenantAdminGuard } from '../../common/tenant-admin.guard';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import {
  CreateInvitationDto,
  ExpireStaleInvitationsDto,
  ListInvitationsQueryDto,
  RevokeInvitationDto,
} from './tenant-invitations.dto';
import { TenantInvitationsService } from './tenant-invitations.service';

@ApiTags('Tenant Invitations (Workspace Plane)')
@ApiBearerAuth()
@Controller('workspace/invitations')
export class WorkspaceInvitationsController {
  constructor(private readonly invitationsService: TenantInvitationsService) {}

  @Get('')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:invitations:read')
  @ApiOperation({ summary: 'List workspace invitations in the active tenant' })
  @ApiOkResponse({ description: 'Paginated workspace invitations retrieved successfully' })
  async listInvitations(
    @Req() req: RequestWithVerifiedTenant,
    @Query() query: ListInvitationsQueryDto,
  ): Promise<TenantInvitationPagePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.invitationsService.listTenantInvitations(ctx, query);
  }

  @Get(':invitationId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:invitations:read')
  @ApiOperation({ summary: 'Retrieve single workspace invitation details in the active tenant' })
  async getInvitationById(
    @Req() req: RequestWithVerifiedTenant,
    @Param('invitationId', new ParseUUIDPipe()) invitationId: string,
  ): Promise<TenantInvitationDetailPayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.invitationsService.getTenantInvitationById(ctx, invitationId);
  }

  @Post('')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:invitations:manage')
  @ApiOperation({ summary: 'Issue a new workspace invitation and enqueue transactional email' })
  async createInvitation(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: CreateInvitationDto,
  ): Promise<IssueInvitationResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.invitationsService.createInvitation(ctx, dto, req);
  }

  @Post('expire-stale')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:invitations:manage')
  @ApiOperation({ summary: 'Expire stale pending invitations for the active tenant' })
  async expireStaleInvitations(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: ExpireStaleInvitationsDto,
  ): Promise<ExpireStaleInvitationsResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.invitationsService.expireStaleInvitations(ctx, dto);
  }

  @Post(':invitationId/resend')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:invitations:manage')
  @ApiOperation({ summary: 'Rotate invitation token, extend expiry, and resend email' })
  async resendInvitation(
    @Req() req: RequestWithVerifiedTenant,
    @Param('invitationId', new ParseUUIDPipe()) invitationId: string,
  ): Promise<IssueInvitationResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.invitationsService.resendInvitation(ctx, invitationId, req);
  }

  @Post(':invitationId/revoke')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantAdminGuard)
  @RequirePermissions('tenant:invitations:manage')
  @ApiOperation({ summary: 'Revoke a pending workspace invitation and wipe unsent outbox token' })
  async revokeInvitation(
    @Req() req: RequestWithVerifiedTenant,
    @Param('invitationId', new ParseUUIDPipe()) invitationId: string,
    @Body() dto: RevokeInvitationDto,
  ): Promise<RevokeInvitationResponsePayload> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }
    return this.invitationsService.revokeInvitation(ctx, invitationId, dto, req);
  }
}
