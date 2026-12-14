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
  type StoredEntitlementVersionRecord,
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
  readonly now?: Date;
}

@Injectable()
export class EntitlementEvaluationService {
  private readonly logger = new Logger(EntitlementEvaluationService.name);
  private static readonly CACHE_TTL_SECONDS = 300;

  constructor(
    private readonly catalogRepo: CatalogRepository,
    private readonly subscriptionRepo: SubscriptionRepository,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  private static isTimestampInFuture(iso: string | null, nowMs: number): boolean {
    if (!iso) return false;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) && parsed > nowMs;
  }

  private static isSubscriptionCurrentlyEntitled(
    sub: SubscriptionRecord | null,
    nowMs: number,
  ): boolean {
    if (!sub) return false;
    switch (sub.status) {
      case 'ACTIVE':
        return true;
      case 'TRIALING':
        return EntitlementEvaluationService.isTimestampInFuture(sub.trialEndsAt, nowMs);
      case 'PAST_DUE':
        return EntitlementEvaluationService.isTimestampInFuture(sub.graceEndsAt, nowMs);
      default:
        return false;
    }
  }

  private static isItemCurrentlyEntitled(
    item: SubscriptionItemRecord,
    sub: SubscriptionRecord | null,
    subActive: boolean,
    nowMs: number,
  ): boolean {
    if (!subActive || !sub) return false;
    switch (item.status) {
      case 'ACTIVE':
        return true;
      case 'TRIALING':
        return EntitlementEvaluationService.isTimestampInFuture(sub.trialEndsAt, nowMs);
      case 'PAST_DUE':
        return EntitlementEvaluationService.isTimestampInFuture(sub.graceEndsAt, nowMs);
      default:
        return false;
    }
  }

  private static isVersionRowTimeExpired(
    meta: StoredEntitlementVersionRecord,
    nowMs: number,
  ): boolean {
    if (meta.subscriptionStatus === 'TRIALING') {
      return (
        meta.liveSubscriptionStatus !== 'TRIALING' ||
        !EntitlementEvaluationService.isTimestampInFuture(meta.trialEndsAt, nowMs)
      );
    }
    if (meta.subscriptionStatus === 'PAST_DUE') {
      return (
        meta.liveSubscriptionStatus !== 'PAST_DUE' ||
        !EntitlementEvaluationService.isTimestampInFuture(meta.graceEndsAt, nowMs)
      );
    }
    return false;
  }

  /**
   * Pure deterministic entitlement precedence evaluator:
   *   Core < Plan / All-Access < Subscription Items < Add-ons < Overrides
   *
   * Enforces trial (`trialEndsAt > now`) and grace (`graceEndsAt > now`) boundaries
   * even before background expiry sweeps execute.
   */
  computeEffectiveEntitlements(
    input: ComputeEntitlementsInput,
  ): Omit<EffectiveEntitlementsSnapshot, 'entitlementVersion' | 'computedAt'> {
    const nowMs = (input.now ?? new Date()).getTime();
    const modules: Record<string, EffectiveModuleEntitlement> = {};
    const features: Record<string, EffectiveFeatureEntitlement> = {};
    const quotas: Record<string, EffectiveQuotaEntitlement> = {};

    const subActive = EntitlementEvaluationService.isSubscriptionCurrentlyEntitled(
      input.subscription,
      nowMs,
    );
    const subscriptionStatus: SubscriptionStatus | 'NONE' =
      input.subscription === null
        ? 'NONE'
        : !subActive &&
            (input.subscription.status === 'TRIALING' ||
              input.subscription.status === 'PAST_DUE')
          ? 'EXPIRED'
          : input.subscription.status;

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
      const itemEnabled = EntitlementEvaluationService.isItemCurrentlyEntitled(
        item,
        input.subscription,
        subActive,
        nowMs,
      );
      if (itemEnabled) {
        modules[item.moduleKey] = {
          enabled: true,
          status: item.status,
          seatLimit: item.seatLimit ?? modules[item.moduleKey]?.seatLimit ?? input.plan?.defaultSeatLimit ?? null,
          source: 'SUBSCRIPTION_ITEM',
        };
      } else if (modules[item.moduleKey]?.source !== 'CORE') {
        modules[item.moduleKey] = {
          enabled: false,
          status: !subActive ? (subscriptionStatus === 'NONE' ? 'EXPIRED' : subscriptionStatus) : item.status,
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

    // 5. Administrative Overrides (highest precedence, except platform-wide SUSPENDED policy)
    const isPlatformSuspended = input.subscription?.status === 'SUSPENDED';
    for (const ov of input.overrides) {
      if (ov.expiresAt !== null && !EntitlementEvaluationService.isTimestampInFuture(ov.expiresAt, nowMs)) {
        continue;
      }
      const val = ov.overrideValue;
      if (ov.overrideKind === 'DISABLE_MODULE') {
        modules[ov.targetKey] = {
          enabled: false,
          status: 'SUSPENDED',
          seatLimit: null,
          source: 'OVERRIDE',
        };
      } else if (isPlatformSuspended) {
        // Explicit suspension policy: overrides cannot restore access while subscription is SUSPENDED
        continue;
      } else if (ov.overrideKind === 'ENABLE_MODULE') {
        modules[ov.targetKey] = {
          enabled: true,
          status: 'ACTIVE',
          seatLimit: typeof val.seatLimit === 'number' ? val.seatLimit : null,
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
    now: Date = new Date(),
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
      now,
    });

    return this.subscriptionRepo.upsertEntitlementSnapshot(tx, computed);
  }

  /**
   * Transactional mutation contract for P3-02+ lifecycle services:
   * executes the subscription/entitlement mutation and bumps/persists
   * `organization_entitlements.entitlement_version` inside the same transaction.
   * Callers MUST invoke `invalidateCache(tenantId)` AFTER the transaction commits.
   */
  async executeEntitlementMutation<T>(
    tx: QueryExecutor,
    tenantId: string,
    mutate: (tx: QueryExecutor) => Promise<T>,
    now: Date = new Date(),
  ): Promise<{ result: T; snapshot: EffectiveEntitlementsSnapshot }> {
    const result = await mutate(tx);
    const snapshot = await this.recomputeAndPersistSnapshot(tx, tenantId, now);
    return { result, snapshot };
  }

  /**
   * Reads effective entitlements using version-checked Redis caching with
   * authoritative PostgreSQL verification.
   *
   * Consistency strategy:
   * - Redis is read best-effort; any Redis failure falls back to PostgreSQL.
   * - PostgreSQL is ALWAYS queried for the authoritative `entitlement_version`
   *   and live trial/grace expiry boundaries (lightweight PK + lateral index lookup).
   * - A stale Redis version, missing PG snapshot, tenant mismatch, or expired
   *   trial/grace boundary NEVER grants access.
   * - PostgreSQL failure fails closed (throws).
   */
  async getEffectiveEntitlements(
    tx: QueryExecutor,
    tenantId: string,
    now: Date = new Date(),
  ): Promise<EffectiveEntitlementsSnapshot> {
    let cached: EffectiveEntitlementsSnapshot | null = null;
    if (this.redisService) {
      try {
        cached = await this.redisService.getAuthJson<EffectiveEntitlementsSnapshot>(
          'entitlements',
          tenantId,
        );
      } catch (err) {
        this.logger.warn(
          `Redis entitlement cache read failed for tenant ${tenantId}; falling back to PostgreSQL: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const pgMeta = await this.subscriptionRepo.getStoredEntitlementVersion(tx, tenantId);
    const isTimeExpired =
      pgMeta !== null &&
      EntitlementEvaluationService.isVersionRowTimeExpired(pgMeta, now.getTime());

    if (
      pgMeta !== null &&
      !isTimeExpired &&
      cached !== null &&
      cached.tenantId === tenantId &&
      cached.entitlementVersion === pgMeta.entitlementVersion
    ) {
      return cached;
    }

    const snapshot =
      pgMeta === null || isTimeExpired
        ? await this.recomputeAndPersistSnapshot(tx, tenantId, now)
        : (await this.subscriptionRepo.getStoredEntitlementSnapshot(tx, tenantId)) ??
          (await this.recomputeAndPersistSnapshot(tx, tenantId, now));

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

  async invalidateCache(tenantId: string): Promise<boolean> {
    if (!this.redisService) return true;
    try {
      await this.redisService.deleteAuthKeys('entitlements', [tenantId]);
      return true;
    } catch (err) {
      this.logger.warn(
        `Failed to invalidate Redis entitlement cache for tenant ${tenantId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  async isModuleEntitled(
    tx: QueryExecutor,
    tenantId: string,
    moduleKey: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const snapshot = await this.getEffectiveEntitlements(tx, tenantId, now);
    return snapshot.modules[moduleKey]?.enabled === true;
  }

  async isFeatureEntitled(
    tx: QueryExecutor,
    tenantId: string,
    featureKey: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const snapshot = await this.getEffectiveEntitlements(tx, tenantId, now);
    return snapshot.features[featureKey]?.enabled === true;
  }
}
