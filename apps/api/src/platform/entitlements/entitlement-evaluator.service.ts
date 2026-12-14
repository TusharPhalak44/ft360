import { Injectable, Logger, Optional } from '@nestjs/common';
import type {
  EffectiveEntitlementsSnapshot,
  EffectiveFeatureEntitlement,
  EffectiveModuleEntitlement,
  EffectiveQuotaEntitlement,
  ModuleCatalogItem,
  PlanDefinition,
  SubscriptionStatus,
} from '@ft360/shared-types';
import { RedisService } from '../../cache/redis.service';
import type { QueryExecutor } from '../../database/database.types';
import {
  CatalogRepository,
  type PlanFeatureMapping,
  type PlanModuleMapping,
} from './catalog.repository';
import {
  type EntitlementOverrideRecord,
  type SubscriptionAddonRecord,
  type SubscriptionItemRecord,
  type SubscriptionRecord,
  SubscriptionRepository,
} from './subscription.repository';

export interface ComputeEntitlementsInput {
  readonly tenantId: string;
  readonly catalogModules: readonly ModuleCatalogItem[];
  readonly subscription: SubscriptionRecord | null;
  readonly plan: PlanDefinition | null;
  readonly planModules: readonly PlanModuleMapping[];
  readonly planFeatures: readonly PlanFeatureMapping[];
  readonly items: readonly SubscriptionItemRecord[];
  readonly addons: readonly SubscriptionAddonRecord[];
  readonly overrides: readonly EntitlementOverrideRecord[];
}

const ACTIVE_ENTITLEMENT_STATUSES = new Set<SubscriptionStatus>([
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
]);

@Injectable()
export class EntitlementEvaluationService {
  private readonly logger = new Logger(EntitlementEvaluationService.name);
  private static readonly CACHE_TTL_SECONDS = 300;

  constructor(
    private readonly catalogRepo: CatalogRepository,
    private readonly subscriptionRepo: SubscriptionRepository,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  /**
   * Pure deterministic entitlement precedence evaluator:
   *   Core < Plan / All-Access < Subscription Items < Add-ons < Overrides
   */
  computeEffectiveEntitlements(
    input: ComputeEntitlementsInput,
  ): Omit<EffectiveEntitlementsSnapshot, 'entitlementVersion' | 'computedAt'> {
    const modules: Record<string, EffectiveModuleEntitlement> = {};
    const features: Record<string, EffectiveFeatureEntitlement> = {};
    const quotas: Record<string, EffectiveQuotaEntitlement> = {};

    const subscriptionStatus: SubscriptionStatus | 'NONE' =
      input.subscription?.status ?? 'NONE';
    const subActive =
      input.subscription !== null &&
      ACTIVE_ENTITLEMENT_STATUSES.has(input.subscription.status);

    // 1. Core Platform modules (always enabled for operational tenants)
    for (const mod of input.catalogModules) {
      if (mod.isCore && mod.lifecycleStatus === 'ACTIVE') {
        modules[mod.moduleKey] = {
          enabled: true,
          status: 'CORE',
          seatLimit: null,
          source: 'CORE',
        };
      }
    }

    // 2. Plan / All-Access baseline
    if (subActive && input.plan) {
      if (input.plan.isAllAccess) {
        for (const mod of input.catalogModules) {
          if (!mod.isCore && mod.lifecycleStatus === 'ACTIVE') {
            modules[mod.moduleKey] = {
              enabled: true,
              status: input.subscription!.status,
              seatLimit: input.plan.defaultSeatLimit,
              source: 'ALL_ACCESS',
            };
          }
        }
      } else {
        for (const pm of input.planModules) {
          modules[pm.moduleKey] = {
            enabled: true,
            status: input.subscription!.status,
            seatLimit: pm.seatLimit ?? input.plan.defaultSeatLimit,
            source: 'PLAN',
          };
        }
      }

      for (const pf of input.planFeatures) {
        features[pf.featureKey] = {
          enabled: pf.enabled,
          limitValue: pf.limitValue,
          source: 'PLAN',
        };
      }
    }

    // 3. Explicit Subscription Items (supports independent & partial cancellation)
    for (const item of input.items) {
      const itemEnabled = ACTIVE_ENTITLEMENT_STATUSES.has(item.status);
      if (itemEnabled) {
        modules[item.moduleKey] = {
          enabled: true,
          status: item.status,
          seatLimit: item.seatLimit ?? modules[item.moduleKey]?.seatLimit ?? input.plan?.defaultSeatLimit ?? null,
          source: 'SUBSCRIPTION_ITEM',
        };
      } else if (modules[item.moduleKey] && modules[item.moduleKey].source !== 'CORE') {
        modules[item.moduleKey] = {
          enabled: false,
          status: item.status,
          seatLimit: item.seatLimit,
          source: 'SUBSCRIPTION_ITEM',
        };
      }
    }

    // 4. Active Add-ons (feature unlocks, additive seats & quotas)
    if (subActive) {
      for (const addon of input.addons) {
        if (addon.status !== 'ACTIVE') continue;
        if (addon.addonKind === 'FEATURE' && addon.featureKey) {
          features[addon.featureKey] = {
            enabled: true,
            limitValue: addon.grantQuantity,
            source: 'ADDON',
          };
        } else if (addon.addonKind === 'QUOTA' && addon.meterKey && addon.grantQuantity !== null) {
          const existing = quotas[addon.meterKey]?.limit ?? 0;
          quotas[addon.meterKey] = {
            limit: existing + addon.grantQuantity * addon.quantity,
            period: 'MONTHLY',
            source: 'ADDON',
          };
        } else if (addon.addonKind === 'SEATS' && addon.grantQuantity !== null) {
          const existing = quotas['workspace.seats']?.limit ?? input.plan?.defaultSeatLimit ?? 0;
          quotas['workspace.seats'] = {
            limit: existing + addon.grantQuantity * addon.quantity,
            period: 'LIFETIME',
            source: 'ADDON',
          };
        }
      }
    }

    // 5. Administrative Overrides (highest precedence)
    for (const ov of input.overrides) {
      const val = ov.overrideValue;
      if (ov.overrideKind === 'ENABLE_MODULE') {
        modules[ov.targetKey] = {
          enabled: true,
          status: 'ACTIVE',
          seatLimit: typeof val.seatLimit === 'number' ? val.seatLimit : null,
          source: 'OVERRIDE',
        };
      } else if (ov.overrideKind === 'DISABLE_MODULE') {
        modules[ov.targetKey] = {
          enabled: false,
          status: 'SUSPENDED',
          seatLimit: null,
          source: 'OVERRIDE',
        };
      } else if (ov.overrideKind === 'SET_FEATURE') {
        features[ov.targetKey] = {
          enabled: Boolean(val.enabled),
          limitValue: typeof val.limitValue === 'number' ? val.limitValue : null,
          source: 'OVERRIDE',
        };
      } else if (ov.overrideKind === 'SET_SEAT_LIMIT') {
        const mod = modules[ov.targetKey];
        if (mod) {
          modules[ov.targetKey] = {
            ...mod,
            seatLimit: typeof val.seatLimit === 'number' ? val.seatLimit : mod.seatLimit,
            source: 'OVERRIDE',
          };
        }
      } else if (ov.overrideKind === 'SET_QUOTA') {
        quotas[ov.targetKey] = {
          limit: typeof val.limit === 'number' ? val.limit : null,
          period:
            val.period === 'DAILY' || val.period === 'LIFETIME' ? val.period : 'MONTHLY',
          source: 'OVERRIDE',
        };
      }
    }

    return {
      tenantId: input.tenantId,
      subscriptionStatus,
      modules,
      features,
      quotas,
    };
  }

  /**
   * Recomputes and persists the authoritative `organization_entitlements`
   * snapshot inside the caller's PostgreSQL transaction.
   */
  async recomputeAndPersistSnapshot(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<EffectiveEntitlementsSnapshot> {
    const [catalogModules, subscription, overrides] = await Promise.all([
      this.catalogRepo.listActiveModules(tx),
      this.subscriptionRepo.getActiveSubscription(tx, tenantId),
      this.subscriptionRepo.listActiveOverrides(tx, tenantId),
    ]);

    const [plan, items, addons] = subscription
      ? await Promise.all([
          this.catalogRepo.getPlanById(subscription.planId, tx),
          this.subscriptionRepo.listSubscriptionItems(tx, tenantId, subscription.id),
          this.subscriptionRepo.listActiveSubscriptionAddons(tx, tenantId, subscription.id),
        ])
      : [null, [], []];

    const [planModules, planFeatures] = plan
      ? await Promise.all([
          this.catalogRepo.listPlanModules(plan.id, tx),
          this.catalogRepo.listPlanFeatures(plan.id, tx),
        ])
      : [[], []];

    const computed = this.computeEffectiveEntitlements({
      tenantId,
      catalogModules,
      subscription,
      plan,
      planModules,
      planFeatures,
      items,
      addons,
      overrides,
    });

    return this.subscriptionRepo.upsertEntitlementSnapshot(tx, computed);
  }

  /**
   * Reads effective entitlements with optional Redis cache and authoritative
   * PostgreSQL fallback. Fails closed if PostgreSQL cannot establish status.
   */
  async getEffectiveEntitlements(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<EffectiveEntitlementsSnapshot> {
    if (this.redisService) {
      try {
        const cached = await this.redisService.getAuthJson<EffectiveEntitlementsSnapshot>(
          'entitlements',
          tenantId,
        );
        if (cached && cached.tenantId === tenantId) {
          return cached;
        }
      } catch (err) {
        this.logger.warn(
          `Redis entitlement cache read failed for tenant ${tenantId}; falling back to PostgreSQL: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const stored = await this.subscriptionRepo.getStoredEntitlementSnapshot(tx, tenantId);
    const snapshot = stored ?? (await this.recomputeAndPersistSnapshot(tx, tenantId));

    if (this.redisService) {
      try {
        await this.redisService.setAuthJson(
          'entitlements',
          tenantId,
          snapshot,
          EntitlementEvaluationService.CACHE_TTL_SECONDS,
        );
      } catch {
        // Non-fatal cache write failure; PostgreSQL remains authoritative
      }
    }

    return snapshot;
  }

  async invalidateCache(tenantId: string): Promise<void> {
    if (!this.redisService) return;
    try {
      await this.redisService.deleteAuthKeys('entitlements', [tenantId]);
    } catch (err) {
      this.logger.warn(
        `Failed to invalidate Redis entitlement cache for tenant ${tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async isModuleEntitled(
    tx: QueryExecutor,
    tenantId: string,
    moduleKey: string,
  ): Promise<boolean> {
    const snapshot = await this.getEffectiveEntitlements(tx, tenantId);
    return snapshot.modules[moduleKey]?.enabled === true;
  }

  async isFeatureEntitled(
    tx: QueryExecutor,
    tenantId: string,
    featureKey: string,
  ): Promise<boolean> {
    const snapshot = await this.getEffectiveEntitlements(tx, tenantId);
    return snapshot.features[featureKey]?.enabled === true;
  }
}
