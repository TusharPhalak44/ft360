import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type {
  AcceptExistingInvitationResponsePayload,
  AcceptNewUserInvitationResponsePayload,
  AuthenticatedPendingInvitationItem,
  DeclineInvitationResponsePayload,
  InvitationPreviewPayload,
} from '@ft360/shared-types';
import { Public } from '../../common/auth.decorators';
import type { RequestWithAuthSession } from '../../common/jwt-auth.guard';
import {
  AcceptExistingInvitationDto,
  AcceptNewUserInvitationDto,
  DeclineInvitationDto,
  PreviewInvitationQueryDto,
} from './tenant-invitations.dto';
import { TenantInvitationsService } from './tenant-invitations.service';

@ApiTags('Tenant Invitations (Recipient & Public Plane)')
@Controller('invitations')
export class PublicInvitationsController {
  constructor(private readonly invitationsService: TenantInvitationsService) {}

  @Public()
  @Get('preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate an invitation token and return masked summary' })
  async previewInvitation(
    @Query() query: PreviewInvitationQueryDto,
  ): Promise<InvitationPreviewPayload> {
    return this.invitationsService.previewInvitation(query.token);
  }

  @Get('pending')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List pending workspace invitations for the authenticated user' })
  async listPendingInvitations(
    @Req() req: RequestWithAuthSession,
  ): Promise<AuthenticatedPendingInvitationItem[]> {
    return this.invitationsService.listPendingForUser(req);
  }

  @Post('accept')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept a workspace invitation as an authenticated existing user' })
  async acceptExistingUser(
    @Body() dto: AcceptExistingInvitationDto,
    @Req() req: RequestWithAuthSession,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AcceptExistingInvitationResponsePayload> {
    return this.invitationsService.acceptExistingUser(dto, req, res);
  }

  @Public()
  @Post('accept-register')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a new user and accept a workspace invitation atomically' })
  async acceptNewUser(
    @Body() dto: AcceptNewUserInvitationDto,
    @Req() req: RequestWithAuthSession,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AcceptNewUserInvitationResponsePayload> {
    return this.invitationsService.acceptNewUser(dto, req, res);
  }

  @Post('decline')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Decline a pending workspace invitation as authenticated recipient' })
  async declineInvitation(
    @Body() dto: DeclineInvitationDto,
    @Req() req: RequestWithAuthSession,
  ): Promise<DeclineInvitationResponsePayload> {
    return this.invitationsService.declineInvitation(dto, req);
  }
}
