import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { EffectiveQuotaEntitlement, SubscriptionStatus } from '@ft360/shared-types';
import {
  TenantMembershipGuard,
  type RequestWithVerifiedTenant,
} from '../../common/tenant-membership.guard';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { CatalogRepository } from '../../platform/entitlements/catalog.repository';
import { EntitlementEvaluationService } from '../../platform/entitlements/entitlement-evaluator.service';
import { SubscriptionRepository } from '../../platform/entitlements/subscription.repository';

export type ModuleAccessState =
  | 'ACTIVE'
  | 'NOT_SUBSCRIBED'
  | 'INACTIVE_OR_EXPIRED'
  | 'SUSPENDED'
  | 'CANCELLED';

export type FeatureAccessState = 'INCLUDED' | 'NOT_INCLUDED' | 'BLOCKED_BY_SUBSCRIPTION';

export interface WorkspaceModuleOverviewItem {
  readonly moduleKey: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly accessState: ModuleAccessState;
  readonly status: SubscriptionStatus | 'CORE' | 'NONE';
  readonly seatLimit: number | null;
}

export interface WorkspaceFeatureOverviewItem {
  readonly featureKey: string;
  readonly enabled: boolean;
  readonly accessState: FeatureAccessState;
  readonly limitValue: number | null;
}

export interface WorkspaceEntitlementsResponseDto {
  readonly tenantId: string;
  readonly entitlementVersion: number;
  readonly subscriptionStatus: SubscriptionStatus | 'NONE';
  readonly trialEndsAt: string | null;
  readonly graceEndsAt: string | null;
  readonly currentPeriodEnd: string | null;
  readonly computedAt: string;
  readonly activeModules: readonly WorkspaceModuleOverviewItem[];
  readonly inactiveModules: readonly WorkspaceModuleOverviewItem[];
  readonly modules: Record<string, WorkspaceModuleOverviewItem>;
  readonly features: Record<string, WorkspaceFeatureOverviewItem>;
  readonly quotas: Record<string, Pick<EffectiveQuotaEntitlement, 'limit' | 'period'>>;
}

function classifyInactiveState(
  subStatus: SubscriptionStatus | 'NONE',
  entryStatus?: SubscriptionStatus | 'CORE',
): ModuleAccessState {
  if (subStatus === 'SUSPENDED' || entryStatus === 'SUSPENDED') return 'SUSPENDED';
  if (entryStatus === 'CANCELLED' || subStatus === 'CANCELLED') return 'CANCELLED';
  if (entryStatus === 'EXPIRED' || subStatus === 'EXPIRED') return 'INACTIVE_OR_EXPIRED';
  if (entryStatus) return 'INACTIVE_OR_EXPIRED';
  return 'NOT_SUBSCRIBED';
}

/**
 * Workspace Effective Entitlements API (`GET /api/v1/workspace/entitlements`).
 *
 * Uses `EntitlementEvaluationService.getEffectiveEntitlements` inside a verified
 * tenant transaction (`FORCE RLS`). Does not require a paid module entitlement
 * to inspect the workspace's own entitlement overview.
 */
@ApiTags('Workspace Entitlements')
@ApiBearerAuth()
@Controller('workspace')
export class WorkspaceEntitlementsController {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly evaluator: EntitlementEvaluationService,
    private readonly catalogRepo: CatalogRepository,
    private readonly subscriptionRepo: SubscriptionRepository,
  ) {}

  @Get('entitlements')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantMembershipGuard)
  @ApiOperation({ summary: 'Get effective entitlements for the authenticated workspace' })
  @ApiOkResponse({ description: 'Workspace effective entitlements retrieved successfully' })
  async getWorkspaceEntitlements(
    @Req() req: RequestWithVerifiedTenant,
  ): Promise<WorkspaceEntitlementsResponseDto> {
    const ctx = req.tenantContext;
    if (!ctx) {
      throw new UnauthorizedException({
        code: 'MISSING_OR_INVALID_AUTH_SESSION',
        message: 'Verified active organization context is required.',
      });
    }

    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const [snapshot, catalogModules, catalogFeatures, activeSub] = await Promise.all([
        this.evaluator.getEffectiveEntitlements(tx, ctx.tenantId),
        this.catalogRepo.listActiveModules(tx),
        this.catalogRepo.listActiveFeatures(tx),
        this.subscriptionRepo.getActiveSubscription(tx, ctx.tenantId),
      ]);

      const activeModules: WorkspaceModuleOverviewItem[] = [];
      const inactiveModules: WorkspaceModuleOverviewItem[] = [];
      const modules: Record<string, WorkspaceModuleOverviewItem> = {};

      for (const mod of catalogModules) {
        const entry = snapshot.modules[mod.moduleKey];
        const enabled = entry?.enabled === true;
        const item: WorkspaceModuleOverviewItem = {
          moduleKey: mod.moduleKey,
          displayName: mod.displayName,
          enabled,
          accessState: enabled
            ? 'ACTIVE'
            : classifyInactiveState(snapshot.subscriptionStatus, entry?.status),
          status: entry?.status ?? 'NONE',
          seatLimit: entry?.seatLimit ?? null,
        };
        modules[mod.moduleKey] = item;
        if (enabled) {
          activeModules.push(item);
        } else {
          inactiveModules.push(item);
        }
      }

      const subBlocked =
        snapshot.subscriptionStatus === 'SUSPENDED' ||
        snapshot.subscriptionStatus === 'EXPIRED' ||
        snapshot.subscriptionStatus === 'CANCELLED';

      const features: Record<string, WorkspaceFeatureOverviewItem> = {};
      for (const feat of catalogFeatures) {
        const entry = snapshot.features[feat.featureKey];
        const enabled = entry?.enabled === true;
        features[feat.featureKey] = {
          featureKey: feat.featureKey,
          enabled,
          accessState: enabled
            ? 'INCLUDED'
            : subBlocked
              ? 'BLOCKED_BY_SUBSCRIPTION'
              : 'NOT_INCLUDED',
          limitValue: entry?.limitValue ?? null,
        };
      }

      const quotas: Record<string, Pick<EffectiveQuotaEntitlement, 'limit' | 'period'>> = {};
      for (const [meterKey, quota] of Object.entries(snapshot.quotas)) {
        quotas[meterKey] = { limit: quota.limit, period: quota.period };
      }

      return {
        tenantId: snapshot.tenantId,
        entitlementVersion: snapshot.entitlementVersion,
        subscriptionStatus: snapshot.subscriptionStatus,
        trialEndsAt: activeSub?.trialEndsAt ?? null,
        graceEndsAt: activeSub?.graceEndsAt ?? null,
        currentPeriodEnd: activeSub?.currentPeriodEnd ?? null,
        computedAt: snapshot.computedAt,
        activeModules,
        inactiveModules,
        modules,
        features,
        quotas,
      };
    });
  }
}
