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
import type { VerifiedTenantContext } from '@ft360/shared-types';
import { RequirePermissions } from '../../common/auth.decorators';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../common/tenant-permission.guard';
import {
  type SubscriptionDetailResult,
  type SubscriptionLifecycleResult,
  SubscriptionLifecycleService,
} from '../../platform/entitlements/subscription-lifecycle.service';
import type { SubscriptionRecord } from '../../platform/entitlements/subscription.repository';
import {
  CancelSubscriptionDto,
  CancelSubscriptionItemDto,
  CreateSubscriptionDto,
  DowngradeSubscriptionDto,
  ListSubscriptionsQueryDto,
  ReasonedLifecycleActionDto,
  UpgradeSubscriptionDto,
  VersionedLifecycleActionDto,
} from './workspace-subscriptions.dto';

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

@ApiTags('Workspace Subscriptions')
@ApiBearerAuth()
@Controller('workspace/subscriptions')
export class WorkspaceSubscriptionsController {
  constructor(private readonly lifecycleService: SubscriptionLifecycleService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:read')
  @ApiOperation({ summary: 'List workspace subscriptions' })
  @ApiOkResponse({ description: 'Workspace subscriptions retrieved successfully' })
  async listSubscriptions(
    @Req() req: RequestWithVerifiedTenant,
    @Query() query: ListSubscriptionsQueryDto,
  ): Promise<{ items: SubscriptionRecord[]; total: number; limit: number; offset: number }> {
    const ctx = requireTenantCtx(req);
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const { items, total } = await this.lifecycleService.listSubscriptions(ctx, limit, offset);
    return { items, total, limit, offset };
  }

  @Get(':subscriptionId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:read')
  @ApiOperation({ summary: 'Get workspace subscription details' })
  async getSubscriptionDetail(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
  ): Promise<SubscriptionDetailResult> {
    return this.lifecycleService.getSubscriptionDetail(requireTenantCtx(req), subscriptionId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Create a workspace subscription with independent modules' })
  async createSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Body() dto: CreateSubscriptionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.createSubscription(requireTenantCtx(req), dto);
  }

  @Post(':subscriptionId/activate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Activate an eligible trialing or past-due subscription' })
  async activateSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: VersionedLifecycleActionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.activateSubscription(
      requireTenantCtx(req),
      subscriptionId,
      dto.expectedVersion,
    );
  }

  @Post(':subscriptionId/renew')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Renew an active or past-due subscription' })
  async renewSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: VersionedLifecycleActionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.renewSubscription(
      requireTenantCtx(req),
      subscriptionId,
      dto.expectedVersion,
      dto.idempotencyKey,
    );
  }

  @Post(':subscriptionId/upgrade')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Upgrade plan, add modules, or add add-ons' })
  async upgradeSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: UpgradeSubscriptionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.upgradeSubscription(requireTenantCtx(req), subscriptionId, dto);
  }

  @Post(':subscriptionId/downgrade')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Downgrade plan, remove modules, or adjust limits' })
  async downgradeSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: DowngradeSubscriptionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.downgradeSubscription(requireTenantCtx(req), subscriptionId, dto);
  }

  @Post(':subscriptionId/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Cancel subscription immediately or at period end' })
  async cancelSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: CancelSubscriptionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.cancelSubscription(
      requireTenantCtx(req),
      subscriptionId,
      dto.expectedVersion,
      Boolean(dto.immediate),
      dto.reason,
    );
  }

  @Post(':subscriptionId/suspend')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Suspend subscription' })
  async suspendSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: ReasonedLifecycleActionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.suspendSubscription(
      requireTenantCtx(req),
      subscriptionId,
      dto.expectedVersion,
      dto.reason,
    );
  }

  @Post(':subscriptionId/reactivate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Reactivate suspended or pending-cancel subscription' })
  async reactivateSubscription(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Body() dto: ReasonedLifecycleActionDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.reactivateSubscription(
      requireTenantCtx(req),
      subscriptionId,
      dto.expectedVersion,
      dto.reason,
    );
  }

  @Post(':subscriptionId/items/:itemId/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard, TenantPermissionGuard)
  @RequirePermissions('tenant:organization:manage')
  @ApiOperation({ summary: 'Cancel an individual module subscription item' })
  async cancelSubscriptionItem(
    @Req() req: RequestWithVerifiedTenant,
    @Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() dto: CancelSubscriptionItemDto,
  ): Promise<SubscriptionLifecycleResult> {
    return this.lifecycleService.cancelSubscriptionItem(
      requireTenantCtx(req),
      subscriptionId,
      itemId,
      Boolean(dto.immediate),
      dto.reason,
    );
  }
}
