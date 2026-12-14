import { randomUUID } from 'node:crypto';
import type { ModuleCatalogItem, PlanDefinition } from '@ft360/shared-types';
import type { RedisService } from '../../src/cache/redis.service';
import type { QueryExecutor } from '../../src/database/database.types';
import {
  type CatalogRepository,
  EntitlementEvaluationService,
  type SubscriptionRepository,
} from '../../src/platform/entitlements';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d100';

const CATALOG_MODULES: ModuleCatalogItem[] = [
  { id: 'm-core', moduleKey: 'core', displayName: 'Core', description: 'Core', lifecycleStatus: 'ACTIVE', isCore: true, sortOrder: 1 },
  { id: 'm-hrms', moduleKey: 'hrms', displayName: 'HRMS', description: 'HRMS', lifecycleStatus: 'ACTIVE', isCore: false, sortOrder: 2 },
  { id: 'm-crm', moduleKey: 'crm', displayName: 'CRM', description: 'CRM', lifecycleStatus: 'ACTIVE', isCore: false, sortOrder: 3 },
  { id: 'm-sales', moduleKey: 'sales', displayName: 'Sales', description: 'Sales', lifecycleStatus: 'ACTIVE', isCore: false, sortOrder: 4 },
];

function makePlan(overrides: Partial<PlanDefinition> = {}): PlanDefinition {
  return {
    id: 'p-1',
    planCode: 'growth-bundle',
    version: 1,
    name: 'Growth Bundle',
    description: 'Bundle',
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

describe('Platform P3-01 — Entitlement Evaluation Precedence & Cache Fallback (Unit)', () => {
  const service = new EntitlementEvaluationService(
    {} as CatalogRepository,
    {} as SubscriptionRepository,
  );

  it('enforces precedence: Core < Plan / All-Access < Subscription Items < Add-ons < Overrides', () => {
    const result = service.computeEffectiveEntitlements({
      tenantId: TENANT_ID,
      catalogModules: CATALOG_MODULES,
      subscription: {
        id: 'sub-1',
        tenantId: TENANT_ID,
        planId: 'p-1',
        status: 'ACTIVE',
        currentPeriodStart: new Date().toISOString(),
        currentPeriodEnd: new Date(Date.now() + 86400000).toISOString(),
        trialEndsAt: null,
        graceEndsAt: null,
        cancelAtPeriodEnd: false,
        cancelledAt: null,
        pendingPlanId: null,
        version: 1,
      },
      plan: makePlan(),
      planModules: [
        { moduleId: 'm-hrms', moduleKey: 'hrms', seatLimit: 10 },
        { moduleId: 'm-crm', moduleKey: 'crm', seatLimit: 20 },
      ],
      planFeatures: [
        { featureId: 'f-1', featureKey: 'crm.custom_fields', enabled: true, limitValue: 50 },
      ],
      items: [
        { id: 'si-1', tenantId: TENANT_ID, subscriptionId: 'sub-1', moduleId: 'm-hrms', moduleKey: 'hrms', status: 'ACTIVE', seatLimit: 15, cancelAtPeriodEnd: false },
        { id: 'si-2', tenantId: TENANT_ID, subscriptionId: 'sub-1', moduleId: 'm-crm', moduleKey: 'crm', status: 'CANCELLED', seatLimit: 20, cancelAtPeriodEnd: true },
      ],
      addons: [
        { id: 'sa-1', tenantId: TENANT_ID, subscriptionId: 'sub-1', addonId: 'a-1', addonCode: 'extra-emails', addonKind: 'QUOTA', featureKey: null, meterKey: 'crm.emails', grantQuantity: 10000, quantity: 2, status: 'ACTIVE' },
        { id: 'sa-2', tenantId: TENANT_ID, subscriptionId: 'sub-1', addonId: 'a-2', addonCode: 'ai-copilot', addonKind: 'FEATURE', featureKey: 'jarvis.copilot', meterKey: null, grantQuantity: null, quantity: 1, status: 'ACTIVE' },
      ],
      overrides: [
        { id: 'ov-1', tenantId: TENANT_ID, overrideKind: 'ENABLE_MODULE', targetKey: 'sales', overrideValue: { seatLimit: 5 }, expiresAt: null },
        { id: 'ov-2', tenantId: TENANT_ID, overrideKind: 'SET_FEATURE', targetKey: 'crm.custom_fields', overrideValue: { enabled: false }, expiresAt: null },
      ],
    });

    expect(result.modules.core.enabled).toBe(true);
    expect(result.modules.core.source).toBe('CORE');
    expect(result.modules.hrms).toEqual({ enabled: true, status: 'ACTIVE', seatLimit: 15, source: 'SUBSCRIPTION_ITEM' });
    expect(result.modules.crm.enabled).toBe(false);
    expect(result.modules.crm.status).toBe('CANCELLED');
    expect(result.modules.sales).toEqual({ enabled: true, status: 'ACTIVE', seatLimit: 5, source: 'OVERRIDE' });
    expect(result.features['jarvis.copilot'].enabled).toBe(true);
    expect(result.features['crm.custom_fields'].enabled).toBe(false);
    expect(result.quotas['crm.emails'].limit).toBe(20000);
  });

  it('unlocks all active non-core modules for All-Access plans', () => {
    const result = service.computeEffectiveEntitlements({
      tenantId: TENANT_ID,
      catalogModules: CATALOG_MODULES,
      subscription: {
        id: 'sub-all',
        tenantId: TENANT_ID,
        planId: 'p-all',
        status: 'TRIALING',
        currentPeriodStart: new Date().toISOString(),
        currentPeriodEnd: new Date(Date.now() + 86400000).toISOString(),
        trialEndsAt: new Date(Date.now() + 86400000).toISOString(),
        graceEndsAt: null,
        cancelAtPeriodEnd: false,
        cancelledAt: null,
        pendingPlanId: null,
        version: 1,
      },
      plan: makePlan({ id: 'p-all', planKind: 'ALL_ACCESS', isAllAccess: true, defaultSeatLimit: 100 }),
      planModules: [],
      planFeatures: [],
      items: [],
      addons: [],
      overrides: [],
    });

    expect(result.modules.hrms.enabled).toBe(true);
    expect(result.modules.crm.enabled).toBe(true);
    expect(result.modules.sales.enabled).toBe(true);
    expect(result.modules.sales.source).toBe('ALL_ACCESS');
  });

  it('falls back to PostgreSQL when Redis fails and fails closed if PostgreSQL fails', async () => {
    const storedSnapshot = {
      tenantId: TENANT_ID,
      entitlementVersion: 3,
      subscriptionStatus: 'ACTIVE' as const,
      modules: { core: { enabled: true, status: 'CORE' as const, seatLimit: null, source: 'CORE' as const } },
      features: {},
      quotas: {},
      computedAt: new Date().toISOString(),
    };
    const subRepo = {
      getStoredEntitlementVersion: jest
        .fn()
        .mockResolvedValueOnce({
          entitlementVersion: 3,
          subscriptionStatus: 'ACTIVE',
          liveSubscriptionStatus: 'ACTIVE',
          trialEndsAt: null,
          graceEndsAt: null,
        })
        .mockRejectedValueOnce(new Error('PG down')),
      getStoredEntitlementSnapshot: jest.fn().mockResolvedValueOnce(storedSnapshot),
    } as unknown as SubscriptionRepository;
    const redis = {
      getAuthJson: jest.fn().mockRejectedValue(new Error('Redis down')),
      setAuthJson: jest.fn().mockRejectedValue(new Error('Redis down')),
    } as unknown as RedisService;

    const evalSvc = new EntitlementEvaluationService({} as CatalogRepository, subRepo, redis);
    const snap = await evalSvc.getEffectiveEntitlements({} as QueryExecutor, TENANT_ID);
    expect(snap.entitlementVersion).toBe(3);

    await expect(evalSvc.getEffectiveEntitlements({} as QueryExecutor, randomUUID())).rejects.toThrow('PG down');
  });

  describe('Issue 1 — Trial & Grace Time-Boundary Enforcement', () => {
    const NOW = new Date('2026-12-14T12:00:00.000Z');
    const FUTURE = new Date('2026-12-14T13:00:00.000Z').toISOString();
    const EXACT_NOW = NOW.toISOString();
    const PAST = new Date('2026-12-14T11:59:59.000Z').toISOString();

    const baseSub = {
      id: 'sub-tb',
      tenantId: TENANT_ID,
      planId: 'p-1',
      currentPeriodStart: '2026-12-01T00:00:00.000Z',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
      trialEndsAt: null as string | null,
      graceEndsAt: null as string | null,
      cancelAtPeriodEnd: false,
      cancelledAt: null,
      pendingPlanId: null,
      version: 1,
    };

    const planModules = [{ moduleId: 'm-hrms', moduleKey: 'hrms', seatLimit: 10 }];

    it.each([
      { label: 'trial ending in the future', status: 'TRIALING' as const, trialEndsAt: FUTURE, graceEndsAt: null, expectedEnabled: true, expectedSubStatus: 'TRIALING' },
      { label: 'trial ending exactly now', status: 'TRIALING' as const, trialEndsAt: EXACT_NOW, graceEndsAt: null, expectedEnabled: false, expectedSubStatus: 'EXPIRED' },
      { label: 'trial already expired', status: 'TRIALING' as const, trialEndsAt: PAST, graceEndsAt: null, expectedEnabled: false, expectedSubStatus: 'EXPIRED' },
      { label: 'grace period in the future', status: 'PAST_DUE' as const, trialEndsAt: null, graceEndsAt: FUTURE, expectedEnabled: true, expectedSubStatus: 'PAST_DUE' },
      { label: 'grace ending exactly now', status: 'PAST_DUE' as const, trialEndsAt: null, graceEndsAt: EXACT_NOW, expectedEnabled: false, expectedSubStatus: 'EXPIRED' },
      { label: 'grace already expired', status: 'PAST_DUE' as const, trialEndsAt: null, graceEndsAt: PAST, expectedEnabled: false, expectedSubStatus: 'EXPIRED' },
      { label: 'missing grace end timestamp', status: 'PAST_DUE' as const, trialEndsAt: null, graceEndsAt: null, expectedEnabled: false, expectedSubStatus: 'EXPIRED' },
      { label: 'active subscription', status: 'ACTIVE' as const, trialEndsAt: null, graceEndsAt: null, expectedEnabled: true, expectedSubStatus: 'ACTIVE' },
    ])('handles $label correctly', ({ status, trialEndsAt, graceEndsAt, expectedEnabled, expectedSubStatus }) => {
      const result = service.computeEffectiveEntitlements({
        tenantId: TENANT_ID,
        catalogModules: CATALOG_MODULES,
        subscription: { ...baseSub, status, trialEndsAt, graceEndsAt },
        plan: makePlan(),
        planModules,
        planFeatures: [],
        items: [],
        addons: [],
        overrides: [],
        now: NOW,
      });

      expect(result.subscriptionStatus).toBe(expectedSubStatus);
      expect(Boolean(result.modules.hrms?.enabled)).toBe(expectedEnabled);
      expect(result.modules.core.enabled).toBe(true);
    });

    it('blocks active subscription items and add-ons when parent subscription is expired (trial/grace elapsed)', () => {
      const result = service.computeEffectiveEntitlements({
        tenantId: TENANT_ID,
        catalogModules: CATALOG_MODULES,
        subscription: { ...baseSub, status: 'TRIALING', trialEndsAt: PAST },
        plan: makePlan(),
        planModules,
        planFeatures: [],
        items: [
          { id: 'si-1', tenantId: TENANT_ID, subscriptionId: 'sub-tb', moduleId: 'm-hrms', moduleKey: 'hrms', status: 'ACTIVE', seatLimit: 10, cancelAtPeriodEnd: false },
        ],
        addons: [
          { id: 'sa-1', tenantId: TENANT_ID, subscriptionId: 'sub-tb', addonId: 'a-1', addonCode: 'extra-emails', addonKind: 'QUOTA', featureKey: null, meterKey: 'crm.emails', grantQuantity: 5000, quantity: 1, status: 'ACTIVE' },
        ],
        overrides: [],
        now: NOW,
      });

      expect(result.subscriptionStatus).toBe('EXPIRED');
      expect(result.modules.hrms.enabled).toBe(false);
      expect(result.quotas['crm.emails']).toBeUndefined();
    });

    it('prevents administrative overrides from restoring access on a SUSPENDED subscription', () => {
      const result = service.computeEffectiveEntitlements({
        tenantId: TENANT_ID,
        catalogModules: CATALOG_MODULES,
        subscription: { ...baseSub, status: 'SUSPENDED' },
        plan: makePlan(),
        planModules,
        planFeatures: [],
        items: [],
        addons: [],
        overrides: [
          { id: 'ov-1', tenantId: TENANT_ID, overrideKind: 'ENABLE_MODULE', targetKey: 'hrms', overrideValue: { seatLimit: 10 }, expiresAt: null },
          { id: 'ov-2', tenantId: TENANT_ID, overrideKind: 'SET_FEATURE', targetKey: 'crm.custom_fields', overrideValue: { enabled: true }, expiresAt: null },
        ],
        now: NOW,
      });

      expect(result.subscriptionStatus).toBe('SUSPENDED');
      expect(result.modules.hrms).toBeUndefined();
      expect(result.features['crm.custom_fields']).toBeUndefined();
    });
  });

  describe('Issue 2 & 3 — Cache Version Consistency & Mutation Contract', () => {
    const makeSnapshot = (tenantId: string, entitlementVersion: number) => ({
      tenantId,
      entitlementVersion,
      subscriptionStatus: 'ACTIVE' as const,
      modules: {
        core: { enabled: true, status: 'CORE' as const, seatLimit: null, source: 'CORE' as const },
        hrms: { enabled: true, status: 'ACTIVE' as const, seatLimit: 10, source: 'PLAN' as const },
      },
      features: {},
      quotas: {},
      computedAt: new Date().toISOString(),
    });

    it('returns cached snapshot when Redis entitlementVersion matches PostgreSQL without querying full JSONB snapshot', async () => {
      const cached = makeSnapshot(TENANT_ID, 5);
      const subRepo = {
        getStoredEntitlementVersion: jest.fn().mockResolvedValue({
          entitlementVersion: 5,
          subscriptionStatus: 'ACTIVE',
          liveSubscriptionStatus: 'ACTIVE',
          trialEndsAt: null,
          graceEndsAt: null,
        }),
        getStoredEntitlementSnapshot: jest.fn(),
      } as unknown as SubscriptionRepository;
      const redis = {
        getAuthJson: jest.fn().mockResolvedValue(cached),
        setAuthJson: jest.fn(),
      } as unknown as RedisService;

      const evalSvc = new EntitlementEvaluationService({} as CatalogRepository, subRepo, redis);
      const snap = await evalSvc.getEffectiveEntitlements({} as QueryExecutor, TENANT_ID);

      expect(snap).toEqual(cached);
      expect(subRepo.getStoredEntitlementSnapshot).not.toHaveBeenCalled();
      expect(redis.setAuthJson).not.toHaveBeenCalled();
    });

    it('rejects stale Redis version, refreshes from PostgreSQL, and handles invalidation failure safely', async () => {
      const stale = makeSnapshot(TENANT_ID, 2);
      const fresh = makeSnapshot(TENANT_ID, 3);
      const subRepo = {
        getStoredEntitlementVersion: jest.fn().mockResolvedValue({
          entitlementVersion: 3,
          subscriptionStatus: 'ACTIVE',
          liveSubscriptionStatus: 'ACTIVE',
          trialEndsAt: null,
          graceEndsAt: null,
        }),
        getStoredEntitlementSnapshot: jest.fn().mockResolvedValue(fresh),
      } as unknown as SubscriptionRepository;
      const redis = {
        getAuthJson: jest.fn().mockResolvedValue(stale),
        setAuthJson: jest.fn().mockResolvedValue(undefined),
        deleteAuthKeys: jest.fn().mockRejectedValue(new Error('Redis delete failed')),
      } as unknown as RedisService;

      const evalSvc = new EntitlementEvaluationService({} as CatalogRepository, subRepo, redis);
      const invalidated = await evalSvc.invalidateCache(TENANT_ID);
      expect(invalidated).toBe(false);

      const snap = await evalSvc.getEffectiveEntitlements({} as QueryExecutor, TENANT_ID);
      expect(snap.entitlementVersion).toBe(3);
      expect(subRepo.getStoredEntitlementSnapshot).toHaveBeenCalledTimes(1);
      expect(redis.setAuthJson).toHaveBeenCalledWith('entitlements', TENANT_ID, fresh, 300);
    });

    it('does not trust orphaned Redis cache when PostgreSQL snapshot is missing and rejects cross-tenant cache payloads', async () => {
      const otherTenantId = randomUUID();
      const crossTenantPayload = makeSnapshot(otherTenantId, 1);
      const recomputed = makeSnapshot(TENANT_ID, 1);

      const catalogRepo = {
        listActiveModules: jest.fn().mockResolvedValue(CATALOG_MODULES),
      } as unknown as CatalogRepository;
      const subRepo = {
        getStoredEntitlementVersion: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            entitlementVersion: 1,
            subscriptionStatus: 'ACTIVE',
            liveSubscriptionStatus: 'ACTIVE',
            trialEndsAt: null,
            graceEndsAt: null,
          }),
        getActiveSubscription: jest.fn().mockResolvedValue(null),
        listActiveOverrides: jest.fn().mockResolvedValue([]),
        upsertEntitlementSnapshot: jest.fn().mockResolvedValue(recomputed),
        getStoredEntitlementSnapshot: jest.fn().mockResolvedValue(recomputed),
      } as unknown as SubscriptionRepository;
      const redis = {
        getAuthJson: jest.fn().mockResolvedValue(crossTenantPayload),
        setAuthJson: jest.fn().mockResolvedValue(undefined),
      } as unknown as RedisService;

      const evalSvc = new EntitlementEvaluationService(catalogRepo, subRepo, redis);

      // Case 1: Missing PG snapshot -> recomputes & persists
      const s1 = await evalSvc.getEffectiveEntitlements({} as QueryExecutor, TENANT_ID);
      expect(s1.tenantId).toBe(TENANT_ID);
      expect(subRepo.upsertEntitlementSnapshot).toHaveBeenCalledTimes(1);

      // Case 2: Cross-tenant payload returned under Tenant A key -> rejected & loaded from PG
      const s2 = await evalSvc.getEffectiveEntitlements({} as QueryExecutor, TENANT_ID);
      expect(s2.tenantId).toBe(TENANT_ID);
      expect(subRepo.getStoredEntitlementSnapshot).toHaveBeenCalledTimes(1);
    });
  });
});
