import {
  BadRequestException,
  type ExecutionContext,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { EffectiveEntitlementsSnapshot, ModuleCatalogItem, PlanDefinition } from '@ft360/shared-types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import type { QueryExecutor } from '../../src/database/database.types';
import { WorkspaceEntitlementsController } from '../../src/modules/workspace-entitlements/workspace-entitlements.controller';
import {
  CatalogController,
  type CatalogRepository,
  type EntitlementEvaluationService,
  FeatureEntitlementGuard,
  ModuleEntitlementGuard,
  REQUIRED_FEATURE_KEY,
  REQUIRED_MODULE_KEY,
  type SubscriptionRepository,
} from '../../src/platform/entitlements';

const TENANT_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d100';
const USER_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d200';
const MEMBERSHIP_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d300';

function makeContext(req: Record<string, unknown>, handler = () => undefined, cls = class {}): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('Platform P3-02A — Catalog APIs, Workspace Entitlements & Guards (Unit)', () => {
  describe('CatalogController', () => {
    const sampleModule: ModuleCatalogItem = {
      id: 'm-hrms',
      moduleKey: 'hrms',
      displayName: 'HRMS',
      description: 'Human Resources',
      lifecycleStatus: 'ACTIVE',
      isCore: false,
      sortOrder: 2,
    };

    const samplePlan: PlanDefinition = {
      id: '0195f3a2-7c40-7b12-9a10-4e8d21b9d999',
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
    };

    const catalogRepo = {
      listActiveModulesPaginated: jest.fn().mockResolvedValue({ items: [sampleModule], total: 1 }),
      getActiveModuleByKey: jest.fn().mockImplementation(async (key: string) => (key === 'hrms' ? sampleModule : null)),
      listActiveFeaturesByModuleId: jest.fn().mockResolvedValue([
        {
          id: 'f-1',
          moduleId: 'm-hrms',
          featureKey: 'hrms.employee.directory',
          displayName: 'Employee Directory',
          description: 'Directory',
          valueType: 'BOOLEAN',
          defaultLimit: null,
          isActive: true,
        },
      ]),
      listActiveFeaturesPaginated: jest.fn().mockResolvedValue({ items: [], total: 0 }),
      listActiveCatalogPlansPaginated: jest.fn().mockResolvedValue({ items: [samplePlan], total: 1 }),
      getActiveCatalogPlanById: jest.fn().mockImplementation(async (id: string) => (id === samplePlan.id ? samplePlan : null)),
      listPlanModules: jest.fn().mockResolvedValue([{ moduleId: 'm-hrms', moduleKey: 'hrms', seatLimit: 10 }]),
      listPlanFeatures: jest.fn().mockResolvedValue([]),
    } as unknown as CatalogRepository;

    const controller = new CatalogController(catalogRepo);

    it('lists modules and plans without exposing internal fields', async () => {
      const mods = await controller.listModules({ limit: 20, offset: 0 });
      expect(mods.total).toBe(1);
      expect(mods.items[0].moduleKey).toBe('hrms');

      const plans = await controller.listPlans({ limit: 20, offset: 0 });
      expect(plans.total).toBe(1);
      expect(plans.items[0]).not.toHaveProperty('tenantId');
      expect(plans.items[0]).not.toHaveProperty('isActive');
    });

    it('validates moduleCode and returns module details or 404', async () => {
      const detail = await controller.getModuleDetail('HRMS');
      expect(detail.moduleKey).toBe('hrms');
      expect(detail.features).toHaveLength(1);
      expect(detail.features[0]).not.toHaveProperty('isActive');

      await expect(controller.getModuleDetail('bad module!')).rejects.toThrow(BadRequestException);
      await expect(controller.getModuleDetail('unknown_mod')).rejects.toThrow(NotFoundException);
    });

    it('returns plan details or 404', async () => {
      const detail = await controller.getPlanDetail(samplePlan.id);
      expect(detail.planCode).toBe('growth-bundle');
      expect(detail.modules).toHaveLength(1);

      await expect(controller.getPlanDetail('0195f3a2-7c40-7b12-9a10-4e8d21b9d000')).rejects.toThrow(NotFoundException);
    });
  });

  describe('WorkspaceEntitlementsController', () => {
    it('requires verified tenant context and distinguishes active, unsubscribed, and suspended/expired states', async () => {
      const snapshot: EffectiveEntitlementsSnapshot = {
        tenantId: TENANT_A,
        entitlementVersion: 2,
        subscriptionStatus: 'ACTIVE',
        modules: {
          core: { enabled: true, status: 'CORE', seatLimit: null, source: 'CORE' },
          hrms: { enabled: true, status: 'ACTIVE', seatLimit: 10, source: 'PLAN' },
          crm: { enabled: false, status: 'CANCELLED', seatLimit: 10, source: 'SUBSCRIPTION_ITEM' },
        },
        features: {
          'hrms.employee.directory': { enabled: true, limitValue: null, source: 'PLAN' },
        },
        quotas: { 'crm.emails': { limit: 1000, period: 'MONTHLY', source: 'ADDON' } },
        computedAt: new Date().toISOString(),
      };

      const txManager = {
        withVerifiedMemberTransaction: jest.fn(async (_ctx, fn) => fn({} as QueryExecutor, MEMBERSHIP_A)),
      } as unknown as TenantTransactionManager;
      const evaluator = {
        getEffectiveEntitlements: jest.fn().mockResolvedValue(snapshot),
      } as unknown as EntitlementEvaluationService;
      const catalogRepo = {
        listActiveModules: jest.fn().mockResolvedValue([
          { id: 'm1', moduleKey: 'core', displayName: 'Core', description: '', lifecycleStatus: 'ACTIVE', isCore: true, sortOrder: 1 },
          { id: 'm2', moduleKey: 'hrms', displayName: 'HRMS', description: '', lifecycleStatus: 'ACTIVE', isCore: false, sortOrder: 2 },
          { id: 'm3', moduleKey: 'crm', displayName: 'CRM', description: '', lifecycleStatus: 'ACTIVE', isCore: false, sortOrder: 3 },
          { id: 'm4', moduleKey: 'sales', displayName: 'Sales', description: '', lifecycleStatus: 'ACTIVE', isCore: false, sortOrder: 4 },
        ]),
        listActiveFeatures: jest.fn().mockResolvedValue([
          { id: 'f1', moduleId: 'm2', featureKey: 'hrms.employee.directory', displayName: 'Dir', description: '', valueType: 'BOOLEAN', defaultLimit: null, isActive: true },
          { id: 'f2', moduleId: 'm3', featureKey: 'crm.pipeline', displayName: 'Pipe', description: '', valueType: 'BOOLEAN', defaultLimit: null, isActive: true },
        ]),
      } as unknown as CatalogRepository;
      const subRepo = {
        getActiveSubscription: jest.fn().mockResolvedValue(null),
      } as unknown as SubscriptionRepository;

      const controller = new WorkspaceEntitlementsController(txManager, evaluator, catalogRepo, subRepo);
      await expect(controller.getWorkspaceEntitlements({} as never)).rejects.toThrow(UnauthorizedException);

      const res = await controller.getWorkspaceEntitlements({
        tenantContext: { tenantId: TENANT_A, actorUserId: USER_A, membershipId: MEMBERSHIP_A, correlationId: 'c1' },
      } as never);

      expect(res.tenantId).toBe(TENANT_A);
      expect(res.modules.hrms.accessState).toBe('ACTIVE');
      expect(res.modules.crm.accessState).toBe('CANCELLED');
      expect(res.modules.sales.accessState).toBe('NOT_SUBSCRIBED');
      expect(res.features['hrms.employee.directory'].accessState).toBe('INCLUDED');
      expect(res.features['crm.pipeline'].accessState).toBe('NOT_INCLUDED');
    });
  });

  describe('ModuleEntitlementGuard & FeatureEntitlementGuard', () => {
    const baseSnapshot: EffectiveEntitlementsSnapshot = {
      tenantId: TENANT_A,
      entitlementVersion: 4,
      subscriptionStatus: 'ACTIVE',
      modules: {
        core: { enabled: true, status: 'CORE', seatLimit: null, source: 'CORE' },
        hrms: { enabled: true, status: 'ACTIVE', seatLimit: 10, source: 'PLAN' },
        crm: { enabled: false, status: 'EXPIRED', seatLimit: 10, source: 'SUBSCRIPTION_ITEM' },
      },
      features: {
        'hrms.employee.directory': { enabled: true, limitValue: null, source: 'PLAN' },
        'crm.pipeline': { enabled: true, limitValue: null, source: 'OVERRIDE' },
      },
      quotas: {},
      computedAt: new Date().toISOString(),
    };

    const txManager = {
      withVerifiedMemberTransaction: jest.fn(async (_ctx, fn) => fn({} as QueryExecutor, MEMBERSHIP_A)),
    } as unknown as TenantTransactionManager;

    it('exempts core platform routes without @RequireModule and enforces module entitlement when present', async () => {
      const reflector = {
        getAllAndOverride: jest.fn().mockReturnValueOnce(undefined).mockReturnValueOnce('hrms').mockReturnValueOnce('sales').mockReturnValueOnce('crm'),
      } as unknown as Reflector;
      const evaluator = {
        getEffectiveEntitlements: jest.fn().mockResolvedValue(baseSnapshot),
      } as unknown as EntitlementEvaluationService;

      const guard = new ModuleEntitlementGuard(reflector, txManager, evaluator);

      // 1. Core platform exemption
      await expect(guard.canActivate(makeContext({}))).resolves.toBe(true);

      // 2. Active module passes
      const req: Record<string, unknown> = {
        tenantContext: { tenantId: TENANT_A, actorUserId: USER_A, membershipId: MEMBERSHIP_A, correlationId: 'c1' },
      };
      await expect(guard.canActivate(makeContext(req))).resolves.toBe(true);
      expect(req.effectiveEntitlementsSnapshot).toEqual(baseSnapshot);

      // 3. Unsubscribed module rejected
      await expect(guard.canActivate(makeContext(req))).rejects.toThrow(ForbiddenException);

      // 4. Expired module rejected
      await expect(guard.canActivate(makeContext(req))).rejects.toThrow(ForbiddenException);

      // 5. Missing tenant context rejected
      const reflector2 = { getAllAndOverride: jest.fn().mockReturnValue('hrms') } as unknown as Reflector;
      const guard2 = new ModuleEntitlementGuard(reflector2, txManager, evaluator);
      await expect(guard2.canActivate(makeContext({}))).rejects.toThrow(UnauthorizedException);

      // 6. Suspended subscription rejected
      const suspendedEval = {
        getEffectiveEntitlements: jest.fn().mockResolvedValue({ ...baseSnapshot, subscriptionStatus: 'SUSPENDED', modules: {} }),
      } as unknown as EntitlementEvaluationService;
      const guard3 = new ModuleEntitlementGuard(reflector2, txManager, suspendedEval);
      await expect(guard3.canActivate(makeContext({ tenantContext: req.tenantContext }))).rejects.toThrow(ForbiddenException);
    });

    it('enforces @RequireFeature including parent module check and catalog validation', async () => {
      const catalogRepo = {
        getActiveFeatureWithModuleKey: jest.fn(async (key: string) => {
          if (key === 'hrms.employee.directory') {
            return { feature: { id: 'f1', moduleId: 'm2', featureKey: key, displayName: 'Dir', description: '', valueType: 'BOOLEAN', defaultLimit: null, isActive: true }, moduleKey: 'hrms' };
          }
          if (key === 'hrms.payroll.run') {
            return { feature: { id: 'f2', moduleId: 'm2', featureKey: key, displayName: 'Payroll', description: '', valueType: 'BOOLEAN', defaultLimit: null, isActive: true }, moduleKey: 'hrms' };
          }
          if (key === 'crm.pipeline') {
            return { feature: { id: 'f3', moduleId: 'm3', featureKey: key, displayName: 'Pipe', description: '', valueType: 'BOOLEAN', defaultLimit: null, isActive: true }, moduleKey: 'crm' };
          }
          return null;
        }),
      } as unknown as CatalogRepository;
      const evaluator = {
        getEffectiveEntitlements: jest.fn().mockResolvedValue(baseSnapshot),
      } as unknown as EntitlementEvaluationService;

      const req = {
        tenantContext: { tenantId: TENANT_A, actorUserId: USER_A, membershipId: MEMBERSHIP_A, correlationId: 'c1' },
      };

      const makeFeatureGuard = (feat?: string) =>
        new FeatureEntitlementGuard(
          { getAllAndOverride: jest.fn().mockReturnValue(feat) } as unknown as Reflector,
          txManager,
          catalogRepo,
          evaluator,
        );

      expect(REQUIRED_MODULE_KEY).toBe('ft360:requiredModule');
      expect(REQUIRED_FEATURE_KEY).toBe('ft360:requiredFeature');

      // No metadata -> exempt
      await expect(makeFeatureGuard(undefined).canActivate(makeContext({}))).resolves.toBe(true);
      // Entitled module + entitled feature -> allowed
      await expect(makeFeatureGuard('hrms.employee.directory').canActivate(makeContext(req))).resolves.toBe(true);
      // Entitled module without feature -> denied
      await expect(makeFeatureGuard('hrms.payroll.run').canActivate(makeContext(req))).rejects.toThrow(ForbiddenException);
      // Unentitled parent module blocks feature even if feature flag is set -> denied
      await expect(makeFeatureGuard('crm.pipeline').canActivate(makeContext(req))).rejects.toThrow(ForbiddenException);
      // Unknown feature -> denied
      await expect(makeFeatureGuard('unknown.feature').canActivate(makeContext(req))).rejects.toThrow(ForbiddenException);
    });
  });
});
