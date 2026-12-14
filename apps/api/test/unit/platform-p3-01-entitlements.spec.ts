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
      getStoredEntitlementSnapshot: jest.fn().mockResolvedValueOnce(storedSnapshot).mockRejectedValueOnce(new Error('PG down')),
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
});
