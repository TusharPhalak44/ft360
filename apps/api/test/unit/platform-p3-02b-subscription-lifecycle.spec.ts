import { BadRequestException, ConflictException } from '@nestjs/common';
import type { PlanDefinition, VerifiedTenantContext } from '@ft360/shared-types';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import {
  assertCanActivate,
  assertCanCancel,
  assertCanModifyPlanOrModules,
  assertCanReactivate,
  assertCanRenew,
  assertCanSuspend,
  calculateNextBillingPeriod,
  type CatalogRepository,
  type EntitlementEvaluationService,
  SubscriptionLifecycleService,
  type SubscriptionRecord,
  type SubscriptionRepository,
  validatePlanAvailableForTenant,
} from '../../src/platform/entitlements';
import type { PlatformDomainEventPublisher } from '../../src/platform/events/domain-event-publisher.service';

const TENANT_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d100';
const TENANT_B = '0195f3a2-7c40-7b12-9a10-4e8d21b9d200';
const USER_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d300';
const MEMBERSHIP_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d400';
const PLAN_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d500';
const SUB_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d600';

const ctxA: VerifiedTenantContext = {
  tenantId: TENANT_A,
  actorUserId: USER_A,
  membershipId: MEMBERSHIP_A,
  correlationId: '0195f3a2-7c40-7b12-9a10-4e8d21b9d700',
};

function makePlan(overrides: Partial<PlanDefinition> = {}): PlanDefinition {
  return {
    id: PLAN_ID,
    planCode: 'growth',
    version: 1,
    name: 'Growth',
    description: 'Growth',
    planKind: 'BUNDLE',
    billingInterval: 'MONTHLY',
    priceCents: 9900,
    currency: 'USD',
    trialScope: 'WORKSPACE',
    trialDays: 14,
    graceDays: 7,
    seatScope: 'WORKSPACE',
    defaultSeatLimit: 25,
    isAllAccess: false,
    tenantId: null,
    isActive: true,
    ...overrides,
  };
}

function makeSub(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    id: SUB_ID,
    tenantId: TENANT_A,
    planId: PLAN_ID,
    status: 'ACTIVE',
    currentPeriodStart: '2026-12-01T00:00:00.000Z',
    currentPeriodEnd: '2027-01-01T00:00:00.000Z',
    trialEndsAt: null,
    graceEndsAt: null,
    cancelAtPeriodEnd: false,
    cancelledAt: null,
    pendingPlanId: null,
    version: 1,
    ...overrides,
  };
}

describe('Platform P3-02B — Subscription Lifecycle Domain & Service (Unit)', () => {
  describe('State Machine & Billing Period Domain Rules', () => {
    it('calculates next billing period for MONTHLY, ANNUAL, and CUSTOM intervals', () => {
      const start = new Date('2026-12-15T00:00:00.000Z');
      expect(calculateNextBillingPeriod(start, 'MONTHLY').end.toISOString()).toBe('2027-01-15T00:00:00.000Z');
      expect(calculateNextBillingPeriod(start, 'ANNUAL').end.toISOString()).toBe('2027-12-15T00:00:00.000Z');
      expect(calculateNextBillingPeriod(start, 'CUSTOM', 45).end.toISOString()).toBe('2027-01-29T00:00:00.000Z');
    });

    it('enforces valid state transitions and rejects invalid transitions', () => {
      expect(() => assertCanActivate('TRIALING')).not.toThrow();
      expect(() => assertCanActivate('PAST_DUE')).not.toThrow();
      expect(() => assertCanActivate('ACTIVE')).toThrow(ConflictException);
      expect(() => assertCanActivate('EXPIRED')).toThrow(ConflictException);

      expect(() => assertCanRenew('ACTIVE')).not.toThrow();
      expect(() => assertCanRenew('PAST_DUE')).not.toThrow();
      expect(() => assertCanRenew('TRIALING')).toThrow(ConflictException);
      expect(() => assertCanRenew('SUSPENDED')).toThrow(ConflictException);

      expect(() => assertCanModifyPlanOrModules('TRIALING')).not.toThrow();
      expect(() => assertCanModifyPlanOrModules('ACTIVE')).not.toThrow();
      expect(() => assertCanModifyPlanOrModules('SUSPENDED')).toThrow(ConflictException);

      expect(() => assertCanCancel('ACTIVE')).not.toThrow();
      expect(() => assertCanCancel('CANCELLED')).toThrow(ConflictException);

      expect(() => assertCanSuspend('PAST_DUE')).not.toThrow();
      expect(() => assertCanSuspend('EXPIRED')).toThrow(ConflictException);

      expect(() => assertCanReactivate('SUSPENDED')).not.toThrow();
      expect(() => assertCanReactivate('CANCELLED')).not.toThrow();
      expect(() => assertCanReactivate('EXPIRED')).toThrow(ConflictException);
      expect(() => assertCanReactivate('ACTIVE')).toThrow(ConflictException);
    });

    it('validates plan availability and tenant scoping', () => {
      expect(() => validatePlanAvailableForTenant(null, TENANT_A)).toThrow(BadRequestException);
      expect(() => validatePlanAvailableForTenant(makePlan({ isActive: false }), TENANT_A)).toThrow(BadRequestException);
      expect(() => validatePlanAvailableForTenant(makePlan({ tenantId: TENANT_B }), TENANT_A)).toThrow(BadRequestException);
      expect(() => validatePlanAvailableForTenant(makePlan({ tenantId: TENANT_A }), TENANT_A)).not.toThrow();
    });
  });

  describe('Service Idempotency, Concurrency & Outbox Contracts', () => {
    it('returns idempotent result for duplicate renewSubscription without mutating state', async () => {
      const sub = makeSub({ status: 'ACTIVE', version: 2 });
      const txManager = {
        withVerifiedMemberTransaction: jest.fn(async (_ctx, fn) => fn({} as QueryExecutor, MEMBERSHIP_A)),
      } as unknown as TenantTransactionManager;
      const subRepo = {
        getSubscriptionById: jest.fn().mockResolvedValue(sub),
        findHistoryByIdempotencyKey: jest.fn().mockResolvedValue(true),
        listSubscriptionItems: jest.fn().mockResolvedValue([]),
        listActiveSubscriptionAddons: jest.fn().mockResolvedValue([]),
        applySubscriptionLifecycleUpdate: jest.fn(),
      } as unknown as SubscriptionRepository;
      const evaluator = {
        getEffectiveEntitlements: jest.fn().mockResolvedValue({ entitlementVersion: 4 }),
        invalidateCache: jest.fn().mockResolvedValue(true),
      } as unknown as EntitlementEvaluationService;
      const eventPublisher = {
        buildEnvelope: jest.fn(),
        publishInTransaction: jest.fn(),
      } as unknown as PlatformDomainEventPublisher;

      const svc = new SubscriptionLifecycleService(
        txManager,
        {} as CatalogRepository,
        subRepo,
        evaluator,
        eventPublisher,
      );

      const res = await svc.renewSubscription(ctxA, SUB_ID, 2, 'renew-key-1');
      expect(res.subscription.version).toBe(2);
      expect(subRepo.applySubscriptionLifecycleUpdate).not.toHaveBeenCalled();
      expect(eventPublisher.publishInTransaction).not.toHaveBeenCalled();
      expect(evaluator.invalidateCache).toHaveBeenCalledWith(TENANT_A);
    });

    it('transitions expiry/grace in caller transaction and publishes domain event', async () => {
      const sub = makeSub({ status: 'TRIALING', version: 1 });
      const expiredSub = makeSub({ status: 'EXPIRED', version: 2 });
      const txManager = {} as TenantTransactionManager;
      const subRepo = {
        getSubscriptionById: jest.fn().mockResolvedValue(sub),
        applySubscriptionLifecycleUpdate: jest.fn().mockResolvedValue(expiredSub),
        updateItemsStatusForSubscription: jest.fn().mockResolvedValue(undefined),
        listSubscriptionItems: jest.fn().mockResolvedValue([]),
        listActiveSubscriptionAddons: jest.fn().mockResolvedValue([]),
      } as unknown as SubscriptionRepository;
      const evaluator = {
        executeEntitlementMutation: jest.fn(async (_tx, _tid, fn) => ({
          result: await fn({} as QueryExecutor),
          snapshot: { entitlementVersion: 5 },
        })),
      } as unknown as EntitlementEvaluationService;
      const eventPublisher = {
        buildEnvelope: jest.fn().mockImplementation((x) => x),
        publishInTransaction: jest.fn().mockResolvedValue(undefined),
      } as unknown as PlatformDomainEventPublisher;

      const svc = new SubscriptionLifecycleService(
        txManager,
        {} as CatalogRepository,
        subRepo,
        evaluator,
        eventPublisher,
      );

      const res = await svc.transitionExpiryOrGraceInTx({} as QueryExecutor, {
        tenantId: TENANT_A,
        subscriptionId: SUB_ID,
        nextStatus: 'EXPIRED',
        correlationId: ctxA.correlationId,
        reason: 'Trial window elapsed',
      });

      expect(res.subscription.status).toBe('EXPIRED');
      expect(res.entitlementVersion).toBe(5);
      expect(eventPublisher.publishInTransaction).toHaveBeenCalledTimes(1);
    });
  });
});
