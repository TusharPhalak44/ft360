import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  DOMAIN_EVENT_TYPES,
  type EffectiveEntitlementsSnapshot,
  type KnownDomainEventType,
  type SubscriptionStatus,
  type VerifiedTenantContext,
} from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { PlatformDomainEventPublisher } from '../events/domain-event-publisher.service';
import {
  assertCanActivate,
  assertCanCancel,
  assertCanModifyPlanOrModules,
  assertCanReactivate,
  assertCanRenew,
  assertCanSuspend,
  calculateNextBillingPeriod,
  validatePlanAvailableForTenant,
} from './subscription-lifecycle.domain';
import { CatalogRepository } from './catalog.repository';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';
import {
  type SubscriptionAddonRecord,
  type SubscriptionHistoryRecord,
  type SubscriptionItemRecord,
  type SubscriptionRecord,
  SubscriptionRepository,
} from './subscription.repository';

export interface SubscriptionLifecycleResult {
  readonly subscription: SubscriptionRecord;
  readonly items: readonly SubscriptionItemRecord[];
  readonly addons: readonly SubscriptionAddonRecord[];
  readonly entitlementVersion: number;
}

export interface SubscriptionDetailResult extends SubscriptionLifecycleResult {
  readonly history: readonly SubscriptionHistoryRecord[];
}

export interface CreateSubscriptionInput {
  readonly planId: string;
  readonly modules?: ReadonlyArray<{ moduleKey: string; seatLimit?: number | null }>;
  readonly addons?: ReadonlyArray<{ addonCode: string; quantity?: number }>;
  readonly startTrial?: boolean;
  readonly trialDays?: number;
  readonly idempotencyKey?: string;
}

export interface UpgradeSubscriptionInput {
  readonly expectedVersion: number;
  readonly targetPlanId?: string;
  readonly addModules?: ReadonlyArray<{ moduleKey: string; seatLimit?: number | null }>;
  readonly addAddons?: ReadonlyArray<{ addonCode: string; quantity?: number }>;
  readonly idempotencyKey?: string;
}

export interface DowngradeSubscriptionInput {
  readonly expectedVersion: number;
  readonly targetPlanId?: string;
  readonly removeModuleKeys?: readonly string[];
  readonly removeAddonCodes?: readonly string[];
  readonly moduleSeatLimits?: ReadonlyArray<{ moduleKey: string; seatLimit: number }>;
  readonly effectiveAt?: 'IMMEDIATE' | 'PERIOD_END';
  readonly idempotencyKey?: string;
}

@Injectable()
export class SubscriptionLifecycleService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly catalogRepo: CatalogRepository,
    private readonly subscriptionRepo: SubscriptionRepository,
    private readonly evaluator: EntitlementEvaluationService,
    @Inject(PlatformDomainEventPublisher)
    private readonly eventPublisher: PlatformDomainEventPublisher,
  ) {}

  async listSubscriptions(
    ctx: VerifiedTenantContext,
    limit: number,
    offset: number,
  ): Promise<{ items: SubscriptionRecord[]; total: number }> {
    return this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.subscriptionRepo.listSubscriptionsPaginated(tx, ctx.tenantId, limit, offset),
    );
  }

  async getSubscriptionDetail(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
  ): Promise<SubscriptionDetailResult> {
    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const sub = await this.subscriptionRepo.getSubscriptionById(tx, ctx.tenantId, subscriptionId);
      if (!sub) {
        throw new NotFoundException({
          code: 'SUBSCRIPTION_NOT_FOUND',
          message: `Subscription '${subscriptionId}' was not found.`,
        });
      }
      const [items, addons, history, snap] = await Promise.all([
        this.subscriptionRepo.listSubscriptionItems(tx, ctx.tenantId, sub.id),
        this.subscriptionRepo.listActiveSubscriptionAddons(tx, ctx.tenantId, sub.id),
        this.subscriptionRepo.listSubscriptionHistory(tx, ctx.tenantId, sub.id, 25, 0),
        this.evaluator.getEffectiveEntitlements(tx, ctx.tenantId),
      ]);
      return {
        subscription: sub,
        items,
        addons,
        history,
        entitlementVersion: snap.entitlementVersion,
      };
    });
  }

  async createSubscription(
    ctx: VerifiedTenantContext,
    input: CreateSubscriptionInput,
  ): Promise<SubscriptionLifecycleResult> {
    const out = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const existingActive = await this.subscriptionRepo.getActiveSubscription(tx, ctx.tenantId);
      if (existingActive) {
        if (input.idempotencyKey) {
          const dup = await this.subscriptionRepo.findHistoryByIdempotencyKey(
            tx,
            ctx.tenantId,
            existingActive.id,
            'SUBSCRIPTION_CREATED',
            input.idempotencyKey,
          );
          if (dup) {
            return this.buildResultInTx(tx, ctx.tenantId, existingActive);
          }
        }
        throw new ConflictException({
          code: 'ACTIVE_SUBSCRIPTION_ALREADY_EXISTS',
          message: 'Organization already has an active or trialing subscription.',
        });
      }

      const plan = await this.catalogRepo.getPlanById(input.planId, tx);
      validatePlanAvailableForTenant(plan, ctx.tenantId);

      const requestedMods = input.modules ?? [];
      const modKeys = requestedMods.map((m) => m.moduleKey.trim().toLowerCase());
      const resolvedModules = await this.resolveAndValidateModules(tx, modKeys);

      const planModules = await this.catalogRepo.listPlanModules(plan.id, tx);
      const itemInputs: Array<{ moduleId: string; seatLimit: number | null }> = [];
      const seenModuleIds = new Set<string>();

      for (const reqMod of requestedMods) {
        const mod = resolvedModules.get(reqMod.moduleKey.trim().toLowerCase())!;
        if (seenModuleIds.has(mod.id)) continue;
        seenModuleIds.add(mod.id);
        itemInputs.push({ moduleId: mod.id, seatLimit: reqMod.seatLimit ?? plan.defaultSeatLimit });
      }

      if (itemInputs.length === 0 && !plan.isAllAccess) {
        for (const pm of planModules) {
          if (seenModuleIds.has(pm.moduleId)) continue;
          seenModuleIds.add(pm.moduleId);
          itemInputs.push({ moduleId: pm.moduleId, seatLimit: pm.seatLimit ?? plan.defaultSeatLimit });
        }
      }

      const now = new Date();
      const useTrial = Boolean(input.startTrial) && (input.trialDays ?? plan.trialDays) > 0;
      const status: SubscriptionStatus = useTrial ? 'TRIALING' : 'ACTIVE';
      const trialDays = input.trialDays ?? plan.trialDays;
      const trialEndsAt = useTrial ? new Date(now.getTime() + trialDays * 86400_000) : null;
      const period = calculateNextBillingPeriod(now, plan.billingInterval);

      const { result: createdSub, snapshot } = await this.evaluator.executeEntitlementMutation(
        tx,
        ctx.tenantId,
        async () => {
          const sub = await this.subscriptionRepo.createSubscriptionWithItems(tx, {
            tenantId: ctx.tenantId,
            planId: plan.id,
            status,
            currentPeriodEnd: trialEndsAt ?? period.end,
            trialEndsAt,
            items: itemInputs,
            actorUserId: ctx.actorUserId,
            correlationId: ctx.correlationId,
          });

          if (input.addons && input.addons.length > 0) {
            const addonMap = await this.resolveAndValidateAddons(
              tx,
              input.addons.map((a) => a.addonCode.trim().toLowerCase()),
            );
            for (const reqAddon of input.addons) {
              const addon = addonMap.get(reqAddon.addonCode.trim().toLowerCase())!;
              await this.subscriptionRepo.activateSubscriptionAddon(tx, {
                tenantId: ctx.tenantId,
                subscriptionId: sub.id,
                addonId: addon.id,
                quantity: reqAddon.quantity ?? 1,
              });
            }
          }

          if (input.idempotencyKey) {
            await this.subscriptionRepo.recordSubscriptionHistory(tx, {
              tenantId: ctx.tenantId,
              subscriptionId: sub.id,
              eventType: 'SUBSCRIPTION_CREATED',
              previousState: null,
              newState: { planId: plan.id, status, idempotencyKey: input.idempotencyKey },
              actorUserId: ctx.actorUserId,
              correlationId: ctx.correlationId,
            });
          }

          return sub;
        },
        now,
      );

      await this.publishLifecycleEvent(
        tx,
        ctx,
        DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CREATED_V1,
        createdSub,
        null,
        snapshot.entitlementVersion,
        { moduleKeys: modKeys },
        input.idempotencyKey ? `sub-create:${ctx.tenantId}:${input.idempotencyKey}` : undefined,
      );

      return this.buildResultInTx(tx, ctx.tenantId, createdSub, snapshot);
    });

    await this.evaluator.invalidateCache(ctx.tenantId);
    return out;
  }

  async activateSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    expectedVersion: number,
  ): Promise<SubscriptionLifecycleResult> {
    return this.runLockedTransition(
      ctx,
      subscriptionId,
      expectedVersion,
      'SUBSCRIPTION_ACTIVATED',
      DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ACTIVATED_V1,
      async (tx, sub, now) => {
        assertCanActivate(sub.status);
        const plan = await this.catalogRepo.getPlanById(sub.planId, tx);
        validatePlanAvailableForTenant(plan, ctx.tenantId);
        const period = calculateNextBillingPeriod(now, plan.billingInterval);

        const updated = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: ctx.tenantId,
          subscriptionId: sub.id,
          expectedVersion,
          status: 'ACTIVE',
          currentPeriodStart: period.start,
          currentPeriodEnd: period.end,
          trialEndsAt: null,
          graceEndsAt: null,
          actorUserId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          eventType: 'SUBSCRIPTION_ACTIVATED',
          previousState: { status: sub.status, version: sub.version },
          newState: { status: 'ACTIVE' },
        });
        await this.subscriptionRepo.updateItemsStatusForSubscription(tx, ctx.tenantId, sub.id, 'ACTIVE');
        return { updated };
      },
    );
  }

  async renewSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<SubscriptionLifecycleResult> {
    const out = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const sub = await this.requireSubscriptionForUpdate(tx, ctx.tenantId, subscriptionId);
      if (idempotencyKey) {
        const dup = await this.subscriptionRepo.findHistoryByIdempotencyKey(
          tx,
          ctx.tenantId,
          sub.id,
          'SUBSCRIPTION_RENEWED',
          idempotencyKey,
        );
        if (dup) {
          return this.buildResultInTx(tx, ctx.tenantId, sub);
        }
      }

      assertCanRenew(sub.status);
      const effectivePlanId = sub.pendingPlanId ?? sub.planId;
      const plan = await this.catalogRepo.getPlanById(effectivePlanId, tx);
      validatePlanAvailableForTenant(plan, ctx.tenantId);

      const now = new Date();
      const baseDate = new Date(sub.currentPeriodEnd).getTime() > now.getTime()
        ? new Date(sub.currentPeriodEnd)
        : now;
      const period = calculateNextBillingPeriod(baseDate, plan.billingInterval);

      const { result: updated, snapshot } = await this.evaluator.executeEntitlementMutation(
        tx,
        ctx.tenantId,
        async () => {
          const next = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
            tenantId: ctx.tenantId,
            subscriptionId: sub.id,
            expectedVersion,
            status: 'ACTIVE',
            planId: effectivePlanId,
            pendingPlanId: null,
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
            graceEndsAt: null,
            actorUserId: ctx.actorUserId,
            correlationId: ctx.correlationId,
            eventType: 'SUBSCRIPTION_RENEWED',
            previousState: { status: sub.status, planId: sub.planId, periodEnd: sub.currentPeriodEnd },
            newState: {
              status: 'ACTIVE',
              planId: effectivePlanId,
              periodEnd: period.end.toISOString(),
              ...(idempotencyKey ? { idempotencyKey } : {}),
            },
          });
          await this.subscriptionRepo.updateItemsStatusForSubscription(tx, ctx.tenantId, sub.id, 'ACTIVE');
          return next;
        },
        now,
      );

      await this.publishLifecycleEvent(
        tx,
        ctx,
        DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_RENEWED_V1,
        updated,
        sub.status,
        snapshot.entitlementVersion,
        undefined,
        idempotencyKey ? `sub-renew:${sub.id}:${idempotencyKey}` : undefined,
      );

      return this.buildResultInTx(tx, ctx.tenantId, updated, snapshot);
    });

    await this.evaluator.invalidateCache(ctx.tenantId);
    return out;
  }

  async upgradeSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    input: UpgradeSubscriptionInput,
  ): Promise<SubscriptionLifecycleResult> {
    return this.runLockedTransition(
      ctx,
      subscriptionId,
      input.expectedVersion,
      'SUBSCRIPTION_UPGRADED',
      DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_UPGRADED_V1,
      async (tx, sub) => {
        assertCanModifyPlanOrModules(sub.status);
        const targetPlanId = input.targetPlanId ?? sub.planId;
        const plan = await this.catalogRepo.getPlanById(targetPlanId, tx);
        validatePlanAvailableForTenant(plan, ctx.tenantId);

        const addMods = input.addModules ?? [];
        const modMap = await this.resolveAndValidateModules(
          tx,
          addMods.map((m) => m.moduleKey.trim().toLowerCase()),
        );
        for (const reqMod of addMods) {
          const mod = modMap.get(reqMod.moduleKey.trim().toLowerCase())!;
          await this.subscriptionRepo.upsertSubscriptionItem(tx, {
            tenantId: ctx.tenantId,
            subscriptionId: sub.id,
            moduleId: mod.id,
            status: sub.status,
            seatLimit: reqMod.seatLimit ?? plan.defaultSeatLimit,
          });
        }

        if (input.addAddons && input.addAddons.length > 0) {
          const addonMap = await this.resolveAndValidateAddons(
            tx,
            input.addAddons.map((a) => a.addonCode.trim().toLowerCase()),
          );
          for (const reqAddon of input.addAddons) {
            const addon = addonMap.get(reqAddon.addonCode.trim().toLowerCase())!;
            await this.subscriptionRepo.activateSubscriptionAddon(tx, {
              tenantId: ctx.tenantId,
              subscriptionId: sub.id,
              addonId: addon.id,
              quantity: reqAddon.quantity ?? 1,
            });
          }
        }

        const updated = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: ctx.tenantId,
          subscriptionId: sub.id,
          expectedVersion: input.expectedVersion,
          planId: targetPlanId,
          pendingPlanId: null,
          actorUserId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          eventType: 'SUBSCRIPTION_UPGRADED',
          previousState: { planId: sub.planId, version: sub.version },
          newState: { planId: targetPlanId, addedModules: addMods.map((m) => m.moduleKey) },
        });
        return { updated, extra: { moduleKeys: addMods.map((m) => m.moduleKey) } };
      },
      input.idempotencyKey ? `sub-upgrade:${subscriptionId}:${input.idempotencyKey}` : undefined,
    );
  }

  async downgradeSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    input: DowngradeSubscriptionInput,
  ): Promise<SubscriptionLifecycleResult> {
    return this.runLockedTransition(
      ctx,
      subscriptionId,
      input.expectedVersion,
      'SUBSCRIPTION_DOWNGRADED',
      DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_DOWNGRADED_V1,
      async (tx, sub) => {
        assertCanModifyPlanOrModules(sub.status);
        const immediate = input.effectiveAt !== 'PERIOD_END';

        let targetPlanId = sub.planId;
        if (input.targetPlanId) {
          const plan = await this.catalogRepo.getPlanById(input.targetPlanId, tx);
          validatePlanAvailableForTenant(plan, ctx.tenantId);
          targetPlanId = plan.id;
        }

        const currentItems = await this.subscriptionRepo.listSubscriptionItems(tx, ctx.tenantId, sub.id);
        const itemByKey = new Map(currentItems.map((i) => [i.moduleKey, i]));

        for (const key of input.removeModuleKeys ?? []) {
          const item = itemByKey.get(key.trim().toLowerCase());
          if (item) {
            await this.subscriptionRepo.cancelSubscriptionItemById(tx, ctx.tenantId, sub.id, item.id, immediate);
          }
        }

        for (const limitUpdate of input.moduleSeatLimits ?? []) {
          const item = itemByKey.get(limitUpdate.moduleKey.trim().toLowerCase());
          if (item) {
            await this.subscriptionRepo.upsertSubscriptionItem(tx, {
              tenantId: ctx.tenantId,
              subscriptionId: sub.id,
              moduleId: item.moduleId,
              status: item.status,
              seatLimit: limitUpdate.seatLimit,
            });
          }
        }

        if (input.removeAddonCodes && input.removeAddonCodes.length > 0) {
          const addonMap = await this.resolveAndValidateAddons(
            tx,
            input.removeAddonCodes.map((c) => c.trim().toLowerCase()),
          );
          for (const code of input.removeAddonCodes) {
            const addon = addonMap.get(code.trim().toLowerCase())!;
            await this.subscriptionRepo.cancelSubscriptionAddon(tx, ctx.tenantId, sub.id, addon.id);
          }
        }

        const updated = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: ctx.tenantId,
          subscriptionId: sub.id,
          expectedVersion: input.expectedVersion,
          planId: immediate ? targetPlanId : undefined,
          pendingPlanId: immediate ? null : targetPlanId,
          actorUserId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          eventType: 'SUBSCRIPTION_DOWNGRADED',
          previousState: { planId: sub.planId, version: sub.version },
          newState: {
            planId: immediate ? targetPlanId : sub.planId,
            pendingPlanId: immediate ? null : targetPlanId,
            removedModules: input.removeModuleKeys ?? [],
          },
        });
        return { updated };
      },
      input.idempotencyKey ? `sub-downgrade:${subscriptionId}:${input.idempotencyKey}` : undefined,
    );
  }

  async cancelSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    expectedVersion: number,
    immediate: boolean,
    reason: string,
  ): Promise<SubscriptionLifecycleResult> {
    return this.runLockedTransition(
      ctx,
      subscriptionId,
      expectedVersion,
      'SUBSCRIPTION_CANCELLED',
      DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_CANCELLED_V1,
      async (tx, sub, now) => {
        assertCanCancel(sub.status);
        const updated = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: ctx.tenantId,
          subscriptionId: sub.id,
          expectedVersion,
          status: immediate ? 'CANCELLED' : undefined,
          cancelAtPeriodEnd: true,
          cancelledAt: now,
          actorUserId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          eventType: 'SUBSCRIPTION_CANCELLED',
          previousState: { status: sub.status, version: sub.version },
          newState: { status: immediate ? 'CANCELLED' : sub.status, immediate, reason },
        });
        if (immediate) {
          await this.subscriptionRepo.updateItemsStatusForSubscription(tx, ctx.tenantId, sub.id, 'CANCELLED', true);
          await this.subscriptionRepo.cancelAllActiveAddonsForSubscription(tx, ctx.tenantId, sub.id);
        }
        return { updated, extra: { reason } };
      },
    );
  }

  async cancelSubscriptionItem(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    itemId: string,
    immediate: boolean,
    reason: string,
  ): Promise<SubscriptionLifecycleResult> {
    const out = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const sub = await this.requireSubscriptionForUpdate(tx, ctx.tenantId, subscriptionId);
      assertCanCancel(sub.status);

      const { result: cancelRes, snapshot } = await this.evaluator.executeEntitlementMutation(
        tx,
        ctx.tenantId,
        async () => {
          const outcome = await this.subscriptionRepo.cancelSubscriptionItemById(
            tx,
            ctx.tenantId,
            sub.id,
            itemId,
            immediate,
          );
          if (!outcome.cancelled) {
            throw new NotFoundException({
              code: 'SUBSCRIPTION_ITEM_NOT_FOUND_OR_INACTIVE',
              message: `Active subscription item '${itemId}' was not found on subscription '${subscriptionId}'.`,
            });
          }
          await this.subscriptionRepo.recordSubscriptionHistory(tx, {
            tenantId: ctx.tenantId,
            subscriptionId: sub.id,
            eventType: 'SUBSCRIPTION_ITEM_CANCELLED',
            previousState: { itemId, moduleKey: outcome.moduleKey },
            newState: { itemId, moduleKey: outcome.moduleKey, immediate, reason },
            actorUserId: ctx.actorUserId,
            correlationId: ctx.correlationId,
          });
          return outcome;
        },
      );

      await this.publishLifecycleEvent(
        tx,
        ctx,
        DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_ITEM_CANCELLED_V1,
        sub,
        sub.status,
        snapshot.entitlementVersion,
        { itemId, moduleKey: cancelRes.moduleKey ?? null, reason },
      );

      return this.buildResultInTx(tx, ctx.tenantId, sub, snapshot);
    });

    await this.evaluator.invalidateCache(ctx.tenantId);
    return out;
  }

  async suspendSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    expectedVersion: number,
    reason: string,
  ): Promise<SubscriptionLifecycleResult> {
    return this.runLockedTransition(
      ctx,
      subscriptionId,
      expectedVersion,
      'SUBSCRIPTION_SUSPENDED',
      DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_SUSPENDED_V1,
      async (tx, sub) => {
        assertCanSuspend(sub.status);
        const updated = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: ctx.tenantId,
          subscriptionId: sub.id,
          expectedVersion,
          status: 'SUSPENDED',
          actorUserId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          eventType: 'SUBSCRIPTION_SUSPENDED',
          previousState: { status: sub.status, version: sub.version },
          newState: { status: 'SUSPENDED', reason },
        });
        await this.subscriptionRepo.updateItemsStatusForSubscription(tx, ctx.tenantId, sub.id, 'SUSPENDED');
        return { updated, extra: { reason } };
      },
    );
  }

  async reactivateSubscription(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    expectedVersion: number,
    reason: string,
  ): Promise<SubscriptionLifecycleResult> {
    return this.runLockedTransition(
      ctx,
      subscriptionId,
      expectedVersion,
      'SUBSCRIPTION_REACTIVATED',
      DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_REACTIVATED_V1,
      async (tx, sub, now) => {
        assertCanReactivate(sub.status);
        if (new Date(sub.currentPeriodEnd).getTime() <= now.getTime()) {
          throw new ConflictException({
            code: 'SUBSCRIPTION_PERIOD_EXPIRED',
            message: 'Cannot reactivate subscription whose billing period has already elapsed.',
          });
        }
        const updated = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: ctx.tenantId,
          subscriptionId: sub.id,
          expectedVersion,
          status: 'ACTIVE',
          cancelAtPeriodEnd: false,
          cancelledAt: null,
          graceEndsAt: null,
          actorUserId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          eventType: 'SUBSCRIPTION_REACTIVATED',
          previousState: { status: sub.status, version: sub.version },
          newState: { status: 'ACTIVE', reason },
        });
        await this.subscriptionRepo.updateItemsStatusForSubscription(tx, ctx.tenantId, sub.id, 'ACTIVE');
        return { updated, extra: { reason } };
      },
    );
  }

  /**
   * Reusable transactional transition for P3-02C worker sweeps (expiry & grace).
   * Caller owns the transaction and post-commit `evaluator.invalidateCache(tenantId)`.
   */
  async transitionExpiryOrGraceInTx(
    tx: QueryExecutor,
    params: {
      tenantId: string;
      subscriptionId: string;
      nextStatus: 'PAST_DUE' | 'EXPIRED' | 'SUSPENDED';
      graceEndsAt?: Date | null;
      correlationId: string;
      reason: string;
    },
  ): Promise<SubscriptionLifecycleResult> {
    const sub = await this.requireSubscriptionForUpdate(tx, params.tenantId, params.subscriptionId);
    const { result: updated, snapshot } = await this.evaluator.executeEntitlementMutation(
      tx,
      params.tenantId,
      async () => {
        const next = await this.subscriptionRepo.applySubscriptionLifecycleUpdate(tx, {
          tenantId: params.tenantId,
          subscriptionId: sub.id,
          expectedVersion: sub.version,
          status: params.nextStatus,
          graceEndsAt: params.graceEndsAt,
          actorUserId: null,
          correlationId: params.correlationId,
          eventType:
            params.nextStatus === 'EXPIRED' ? 'SUBSCRIPTION_EXPIRED' : `SUBSCRIPTION_${params.nextStatus}`,
          previousState: { status: sub.status, version: sub.version },
          newState: { status: params.nextStatus, reason: params.reason },
        });
        await this.subscriptionRepo.updateItemsStatusForSubscription(tx, params.tenantId, sub.id, params.nextStatus);
        return next;
      },
    );

    const eventType =
      params.nextStatus === 'SUSPENDED'
        ? DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_SUSPENDED_V1
        : DOMAIN_EVENT_TYPES.PLATFORM_SUBSCRIPTION_EXPIRED_V1;
    const env = this.eventPublisher.buildEnvelope({
      eventType,
      tenantId: params.tenantId,
      aggregateType: 'subscription',
      aggregateId: updated.id,
      producerModule: 'platform-entitlements',
      correlationId: params.correlationId,
      payload: {
        subscriptionId: updated.id,
        planId: updated.planId,
        previousStatus: sub.status,
        currentStatus: updated.status,
        entitlementVersion: snapshot.entitlementVersion,
        reason: params.reason,
      },
    });
    await this.eventPublisher.publishInTransaction(tx, env);

    return this.buildResultInTx(tx, params.tenantId, updated, snapshot);
  }

  private async runLockedTransition(
    ctx: VerifiedTenantContext,
    subscriptionId: string,
    expectedVersion: number,
    _historyEvent: string,
    domainEventType: KnownDomainEventType,
    fn: (
      tx: QueryExecutor,
      sub: SubscriptionRecord,
      now: Date,
    ) => Promise<{ updated: SubscriptionRecord; extra?: { reason?: string; moduleKeys?: string[] } }>,
    idempotencyKey?: string,
  ): Promise<SubscriptionLifecycleResult> {
    const out = await this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const sub = await this.requireSubscriptionForUpdate(tx, ctx.tenantId, subscriptionId);
      const now = new Date();
      let extraOut: { reason?: string; moduleKeys?: string[] } | undefined;

      const { result: updated, snapshot } = await this.evaluator.executeEntitlementMutation(
        tx,
        ctx.tenantId,
        async () => {
          const res = await fn(tx, sub, now);
          extraOut = res.extra;
          return res.updated;
        },
        now,
      );

      await this.publishLifecycleEvent(
        tx,
        ctx,
        domainEventType,
        updated,
        sub.status,
        snapshot.entitlementVersion,
        extraOut,
        idempotencyKey,
      );

      return this.buildResultInTx(tx, ctx.tenantId, updated, snapshot);
    });

    await this.evaluator.invalidateCache(ctx.tenantId);
    return out;
  }

  private async requireSubscriptionForUpdate(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
  ): Promise<SubscriptionRecord> {
    const sub = await this.subscriptionRepo.getSubscriptionById(tx, tenantId, subscriptionId, true);
    if (!sub) {
      throw new NotFoundException({
        code: 'SUBSCRIPTION_NOT_FOUND',
        message: `Subscription '${subscriptionId}' was not found.`,
      });
    }
    return sub;
  }

  private async resolveAndValidateModules(
    tx: QueryExecutor,
    moduleKeys: readonly string[],
  ) {
    if (moduleKeys.length === 0) return new Map();
    const found = await this.catalogRepo.getActiveModulesByKeys(moduleKeys, tx);
    const byKey = new Map(found.map((m) => [m.moduleKey, m]));
    for (const key of moduleKeys) {
      if (!byKey.has(key)) {
        throw new BadRequestException({
          code: 'INVALID_OR_INACTIVE_MODULE',
          message: `Module '${key}' does not exist or is not active.`,
        });
      }
    }
    return byKey;
  }

  private async resolveAndValidateAddons(
    tx: QueryExecutor,
    addonCodes: readonly string[],
  ) {
    if (addonCodes.length === 0) return new Map();
    const found = await this.catalogRepo.getActiveAddonsByCodes(addonCodes, tx);
    const byCode = new Map(found.map((a) => [a.addonCode, a]));
    for (const code of addonCodes) {
      if (!byCode.has(code)) {
        throw new BadRequestException({
          code: 'INVALID_OR_INACTIVE_ADDON',
          message: `Add-on '${code}' does not exist or is not active.`,
        });
      }
    }
    return byCode;
  }

  private async publishLifecycleEvent(
    tx: QueryExecutor,
    ctx: VerifiedTenantContext,
    eventType: KnownDomainEventType,
    sub: SubscriptionRecord,
    previousStatus: SubscriptionStatus | null,
    entitlementVersion: number,
    extra?: { reason?: string; moduleKeys?: string[]; itemId?: string | null; moduleKey?: string | null },
    idempotencyKey?: string,
  ): Promise<void> {
    const env = this.eventPublisher.buildEnvelope({
      eventType,
      tenantId: ctx.tenantId,
      aggregateType: 'subscription',
      aggregateId: sub.id,
      producerModule: 'platform-entitlements',
      correlationId: ctx.correlationId,
      payload: {
        subscriptionId: sub.id,
        planId: sub.planId,
        previousStatus,
        currentStatus: sub.status,
        entitlementVersion,
        actorUserId: ctx.actorUserId,
        ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
        ...(extra?.moduleKeys !== undefined ? { moduleKeys: extra.moduleKeys } : {}),
        ...(extra?.itemId !== undefined ? { itemId: extra.itemId } : {}),
        ...(extra?.moduleKey !== undefined ? { moduleKey: extra.moduleKey } : {}),
      },
      ...(idempotencyKey ? { metadata: { idempotencyKey } } : {}),
    });
    await this.eventPublisher.publishInTransaction(tx, env);
  }

  private async buildResultInTx(
    tx: QueryExecutor,
    tenantId: string,
    sub: SubscriptionRecord,
    snapshot?: EffectiveEntitlementsSnapshot,
  ): Promise<SubscriptionLifecycleResult> {
    const [items, addons, snap] = await Promise.all([
      this.subscriptionRepo.listSubscriptionItems(tx, tenantId, sub.id),
      this.subscriptionRepo.listActiveSubscriptionAddons(tx, tenantId, sub.id),
      snapshot ? Promise.resolve(snapshot) : this.evaluator.getEffectiveEntitlements(tx, tenantId),
    ]);
    return {
      subscription: sub,
      items,
      addons,
      entitlementVersion: snap.entitlementVersion,
    };
  }
}
