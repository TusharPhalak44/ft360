import { createHash, randomUUID } from 'node:crypto';
import { Controller, Get, type INestApplication, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { RequirePermissions } from '../../src/common/auth.decorators';
import { TenantMembershipGuard } from '../../src/common/tenant-membership.guard';
import { TenantPermissionGuard } from '../../src/common/tenant-permission.guard';
import { loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { AuthModule } from '../../src/modules/auth/auth.module';
import { AuthRepository } from '../../src/modules/auth/auth.repository';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { TokenService } from '../../src/modules/auth/token.service';
import { FoundationDbModule } from '../../src/modules/foundation-db/foundation-db.module';
import { TenantAuditModule } from '../../src/modules/tenant-audit/tenant-audit.module';
import {
  EntitlementEvaluationService,
  FeatureEntitlementGuard,
  ModuleEntitlementGuard,
  PlatformEntitlementsModule,
  RequireFeature,
  RequireModule,
  SubscriptionRepository,
} from '../../src/platform/entitlements';

jest.setTimeout(60000);

@Controller('p3-02a-test')
class P302aTestProtectedController {
  @Get('hrms-dir')
  @UseGuards(
    TenantMembershipGuard,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
    TenantPermissionGuard,
  )
  @RequireModule('HRMS')
  @RequireFeature('hrms.employee_directory')
  @RequirePermissions('tenant:members:read')
  getHrmsDirectory(): { ok: boolean } {
    return { ok: true };
  }

  @Get('hrms-missing-feature')
  @UseGuards(
    TenantMembershipGuard,
    ModuleEntitlementGuard,
    FeatureEntitlementGuard,
    TenantPermissionGuard,
  )
  @RequireModule('HRMS')
  @RequireFeature('hrms.payroll_unentitled_test')
  @RequirePermissions('tenant:members:read')
  getHrmsMissingFeature(): { ok: boolean } {
    return { ok: true };
  }

  @Get('crm-only')
  @UseGuards(TenantMembershipGuard, ModuleEntitlementGuard, TenantPermissionGuard)
  @RequireModule('CRM')
  @RequirePermissions('tenant:members:read')
  getCrmOnly(): { ok: boolean } {
    return { ok: true };
  }

  @Get('core-platform')
  @UseGuards(TenantMembershipGuard, ModuleEntitlementGuard)
  getCorePlatform(): { ok: boolean } {
    return { ok: true };
  }
}

describe('Platform P3-02A — Catalog APIs, Effective Entitlements & Guards (Integration)', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let migratorPool: Pool;
  let txManager: TenantTransactionManager;
  let subRepo: SubscriptionRepository;
  let evaluator: EntitlementEvaluationService;
  let passwordHashService: PasswordHashService;
  let authRepo: AuthRepository;
  let tokenService: TokenService;

  let tenantAId: string;
  let tenantBId: string;
  let userAId: string;
  let userANoPermId: string;
  let userBId: string;
  let membershipAId: string;
  let membershipANoPermId: string;
  let membershipBId: string;
  let tokenA: string;
  let tokenANoPerm: string;
  let tokenB: string;

  let hrmsModuleId: string;
  let testPlanId: string;
  let dirFeatureId: string;
  let payrollFeatureId: string;
  const corrId = randomUUID();

  async function issueAccessToken(userId: string, tenantId: string, membershipId: string): Promise<string> {
    const familyId = randomUUID();
    const sessionId = randomUUID();
    const refreshHash = createHash('sha256').update(randomUUID()).digest('hex');
    const csrfHash = createHash('sha256').update(randomUUID()).digest('hex');
    await migratorPool.query(
      `INSERT INTO public.auth_sessions (id, family_id, user_id, active_tenant_id, active_membership_id, refresh_token_hash, csrf_secret_hash, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + INTERVAL '1 hour', NOW() + INTERVAL '1 day')`,
      [sessionId, familyId, userId, tenantId, membershipId, refreshHash, csrfHash],
    );
    return tokenService.signAccessToken({
      userId,
      sessionId,
      activeTenantId: tenantId,
      activeMembershipId: membershipId,
      isPlatformSuperAdmin: false,
    });
  }

  beforeAll(async () => {
    config = loadAppConfig();
    migratorPool = new Pool({ connectionString: config.database.migratorUrl });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule,
        PlatformEntitlementsModule,
        AuthModule,
        FoundationDbModule,
        TenantAuditModule,
      ],
      controllers: [P302aTestProtectedController],
    }).compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    txManager = app.get(TenantTransactionManager);
    subRepo = app.get(SubscriptionRepository);
    evaluator = app.get(EntitlementEvaluationService);
    passwordHashService = app.get(PasswordHashService);
    authRepo = app.get(AuthRepository);
    tokenService = app.get(TokenService);
    void authRepo;

    const suffix = randomUUID().slice(0, 8);
    const pwHash = await passwordHashService.hashPassword('P302a#Secure2026!');

    const insertUser = async (email: string, name: string) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.users (email, password_hash, full_name, status, email_verified)
         VALUES ($1, $2, $3, 'ACTIVE', TRUE) RETURNING id`,
        [email, pwHash, name],
      );
      return r.rows[0].id;
    };

    userAId = await insertUser(`p302a-a-${suffix}@ft360.test`, 'User A');
    userANoPermId = await insertUser(`p302a-noperm-${suffix}@ft360.test`, 'User A NoPerm');
    userBId = await insertUser(`p302a-b-${suffix}@ft360.test`, 'User B');

    const insertTenant = async (name: string, slug: string) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenants (legal_name, display_name, slug, status)
         VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
        [name, slug],
      );
      return r.rows[0].id;
    };

    tenantAId = await insertTenant(`P302A Tenant A ${suffix}`, `p302a-a-${suffix}`);
    tenantBId = await insertTenant(`P302A Tenant B ${suffix}`, `p302a-b-${suffix}`);

    const insertMember = async (tenantId: string, userId: string, isOwner: boolean) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, status, is_primary_owner)
         VALUES ($1, $2, 'ACTIVE', $3) RETURNING id`,
        [tenantId, userId, isOwner],
      );
      return r.rows[0].id;
    };

    membershipAId = await insertMember(tenantAId, userAId, true);
    membershipANoPermId = await insertMember(tenantAId, userANoPermId, false);
    membershipBId = await insertMember(tenantBId, userBId, true);

    // Grant tenant:members:read to userAId (via custom role) and NO permissions to userANoPermId
    const permRes = await migratorPool.query<{ id: string }>(
      `SELECT id FROM public.permissions WHERE code = 'tenant:members:read'`,
    );
    const readPermId = permRes.rows[0].id;

    const roleARes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.roles (tenant_id, slug, name, description, is_system_role)
       VALUES ($1, 'p302a_reader', 'P302A Reader', 'Test', FALSE) RETURNING id`,
      [tenantAId],
    );
    const roleAId = roleARes.rows[0].id;
    await migratorPool.query(
      `INSERT INTO public.role_permissions (tenant_id, role_id, permission_id) VALUES ($1, $2, $3)`,
      [tenantAId, roleAId, readPermId],
    );
    await migratorPool.query(
      `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id) VALUES ($1, $2, $3)`,
      [tenantAId, membershipAId, roleAId],
    );

    const mods = await migratorPool.query<{ id: string; module_key: string }>(
      `SELECT id, module_key FROM public.module_catalog WHERE module_key IN ('hrms')`,
    );
    hrmsModuleId = mods.rows.find((m) => m.module_key === 'hrms')!.id;

    // Ensure test features exist
    const upsertFeature = async (key: string, name: string) => {
      const existing = await migratorPool.query<{ id: string }>(
        `SELECT id FROM public.feature_catalog WHERE feature_key = $1`,
        [key],
      );
      if (existing.rows[0]) return existing.rows[0].id;
      const ins = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.feature_catalog (module_id, feature_key, display_name, description, value_type, is_active)
         VALUES ($1, $2, $3, $4, 'BOOLEAN', TRUE) RETURNING id`,
        [hrmsModuleId, key, name, name],
      );
      return ins.rows[0].id;
    };
    dirFeatureId = await upsertFeature('hrms.employee_directory', 'Employee Directory');
    payrollFeatureId = await upsertFeature('hrms.payroll_unentitled_test', 'Payroll Unentitled Test');

    const planRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.plans (plan_code, version, name, description, plan_kind, default_seat_limit, tenant_id, is_active)
       VALUES ($1, 1, 'P302A Bundle', 'Bundle', 'BUNDLE', 25, NULL, TRUE) RETURNING id`,
      [`p302a-bundle-${suffix}`],
    );
    testPlanId = planRes.rows[0].id;
    await migratorPool.query(
      `INSERT INTO public.plan_modules (plan_id, module_id, seat_limit) VALUES ($1, $2, 10)`,
      [testPlanId, hrmsModuleId],
    );
    await migratorPool.query(
      `INSERT INTO public.plan_features (plan_id, feature_id, enabled) VALUES ($1, $2, TRUE)`,
      [testPlanId, dirFeatureId],
    );

    // Tenant A: ACTIVE subscription with HRMS enabled + CRM omitted (not subscribed)
    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        await subRepo.createSubscriptionWithItems(tx, {
          tenantId: tenantAId,
          planId: testPlanId,
          status: 'ACTIVE',
          currentPeriodEnd: new Date(Date.now() + 86400_000),
          items: [{ moduleId: hrmsModuleId, seatLimit: 10 }],
          actorUserId: userAId,
          correlationId: corrId,
        });
        await evaluator.recomputeAndPersistSnapshot(tx, tenantAId);
      },
    );

    // Tenant B: Expired TRIALING subscription (before worker sweep)
    await txManager.withTenantTransaction(
      { tenantId: tenantBId, actorUserId: userBId, correlationId: corrId },
      async (tx) => {
        await subRepo.createSubscriptionWithItems(tx, {
          tenantId: tenantBId,
          planId: testPlanId,
          status: 'TRIALING',
          currentPeriodEnd: new Date(Date.now() + 86400_000),
          trialEndsAt: new Date(Date.now() - 60_000),
          items: [{ moduleId: hrmsModuleId, seatLimit: 5 }],
          actorUserId: userBId,
          correlationId: corrId,
        });
        await evaluator.recomputeAndPersistSnapshot(tx, tenantBId);
      },
    );

    [tokenA, tokenANoPerm, tokenB] = await Promise.all([
      issueAccessToken(userAId, tenantAId, membershipAId),
      issueAccessToken(userANoPermId, tenantAId, membershipANoPermId),
      issueAccessToken(userBId, tenantBId, membershipBId),
    ]);
  });

  afterAll(async () => {
    try {
      if (migratorPool) {
        if (tenantAId && tenantBId) {
          await migratorPool.query(`DELETE FROM public.auth_sessions WHERE active_tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.user_role_assignments WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.role_permissions WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.roles WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.organization_entitlements WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscription_history WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscription_items WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscriptions WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.tenant_memberships WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
        }
        if (userAId && userANoPermId && userBId) {
          await migratorPool.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [[userAId, userANoPermId, userBId]]);
        }
        if (testPlanId) {
          await migratorPool.query(`DELETE FROM public.plan_features WHERE plan_id = $1`, [testPlanId]);
          await migratorPool.query(`DELETE FROM public.plan_modules WHERE plan_id = $1`, [testPlanId]);
          await migratorPool.query(`DELETE FROM public.plans WHERE id = $1`, [testPlanId]);
        }
        if (payrollFeatureId) {
          await migratorPool.query(`DELETE FROM public.feature_catalog WHERE id = ANY($1::uuid[]) AND feature_key IN ('hrms.employee_directory', 'hrms.payroll_unentitled_test')`, [[dirFeatureId, payrollFeatureId]]);
        }
      }
    } finally {
      await app?.close();
      await migratorPool?.end();
    }
  });

  it('enforces authentication on catalog endpoints and returns public catalog offerings even for unsubscribed modules', async () => {
    await request(app.getHttpServer()).get('/api/v1/catalog/modules').expect(401);
    await request(app.getHttpServer()).get('/api/v1/catalog/plans').expect(401);

    const modsRes = await request(app.getHttpServer())
      .get('/api/v1/catalog/modules')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(modsRes.body.data.items.some((m: { moduleKey: string }) => m.moduleKey === 'crm')).toBe(true);

    // User A is NOT subscribed to CRM, yet can inspect CRM module details
    const crmRes = await request(app.getHttpServer())
      .get('/api/v1/catalog/modules/crm')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(crmRes.body.data.moduleKey).toBe('crm');

    await request(app.getHttpServer())
      .get('/api/v1/catalog/modules/invalid!code')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(400);

    const plansRes = await request(app.getHttpServer())
      .get('/api/v1/catalog/plans')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(plansRes.body.data.items.some((p: { id: string }) => p.id === testPlanId)).toBe(true);
    expect(plansRes.body.data.items[0]).not.toHaveProperty('tenantId');

    const planDetail = await request(app.getHttpServer())
      .get(`/api/v1/catalog/plans/${testPlanId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(planDetail.body.data.modules.some((m: { moduleKey: string }) => m.moduleKey === 'hrms')).toBe(true);

    await request(app.getHttpServer())
      .get('/api/v1/catalog/plans/not-a-uuid')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(400);
  });

  it('returns tenant-isolated effective entitlements and distinguishes active, unsubscribed, and expired states', async () => {
    const resA = await request(app.getHttpServer())
      .get('/api/v1/workspace/entitlements')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(resA.body.data.tenantId).toBe(tenantAId);
    expect(resA.body.data.modules.hrms.enabled).toBe(true);
    expect(resA.body.data.modules.hrms.accessState).toBe('ACTIVE');
    expect(resA.body.data.modules.crm.enabled).toBe(false);
    expect(resA.body.data.modules.crm.accessState).toBe('NOT_SUBSCRIBED');
    expect(resA.body.data.features['hrms.employee_directory'].enabled).toBe(true);

    const resB = await request(app.getHttpServer())
      .get('/api/v1/workspace/entitlements')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(resB.body.data.tenantId).toBe(tenantBId);
    expect(resB.body.data.subscriptionStatus).toBe('EXPIRED');
    expect(resB.body.data.modules.hrms.enabled).toBe(false);
    expect(resB.body.data.modules.hrms.accessState).toBe('INACTIVE_OR_EXPIRED');
  });

  it('enforces ModuleEntitlementGuard, FeatureEntitlementGuard, and TenantPermissionGuard independently', async () => {
    // 1. Core platform route exempt from paid module guard
    await request(app.getHttpServer())
      .get('/api/v1/p3-02a-test/core-platform')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);

    // 2. Tenant A with HRMS + feature + RBAC permission -> 200
    await request(app.getHttpServer())
      .get('/api/v1/p3-02a-test/hrms-dir')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    // 3. Tenant A with HRMS + feature BUT missing RBAC permission -> 403 INSUFFICIENT_TENANT_PERMISSIONS
    const noPermRes = await request(app.getHttpServer())
      .get('/api/v1/p3-02a-test/hrms-dir')
      .set('Authorization', `Bearer ${tokenANoPerm}`)
      .expect(403);
    expect(noPermRes.body.error?.code ?? noPermRes.body.code).toBe('INSUFFICIENT_TENANT_PERMISSIONS');

    // 4. Tenant A with HRMS entitled but unentitled feature -> 403 FEATURE_NOT_ENTITLED
    const noFeatRes = await request(app.getHttpServer())
      .get('/api/v1/p3-02a-test/hrms-missing-feature')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(403);
    expect(noFeatRes.body.error?.code ?? noFeatRes.body.code).toBe('FEATURE_NOT_ENTITLED');

    // 5. Tenant A without CRM entitlement -> 403 MODULE_NOT_ENTITLED
    const noModRes = await request(app.getHttpServer())
      .get('/api/v1/p3-02a-test/crm-only')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(403);
    expect(noModRes.body.error?.code ?? noModRes.body.code).toBe('MODULE_NOT_ENTITLED');

    // 6. Tenant B with expired trial -> 403 SUBSCRIPTION_EXPIRED_OR_INACTIVE
    const expiredRes = await request(app.getHttpServer())
      .get('/api/v1/p3-02a-test/hrms-dir')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);
    expect(expiredRes.body.error?.code ?? expiredRes.body.code).toBe('SUBSCRIPTION_EXPIRED_OR_INACTIVE');
  });

  it('excludes inactive features and inactive modules from catalog reads, plan details, and workspace entitlements', async () => {
    const suffix = randomUUID().slice(0, 8);
    let retiredModId = '';
    let retiredModFeatId = '';
    let inactiveFeatId = '';
    let consistencyPlanId = '';

    try {
      const mRes = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.module_catalog (module_key, display_name, description, lifecycle_status, is_core, sort_order)
         VALUES ($1, 'Retired Mod', 'Retired', 'RETIRED', FALSE, 999) RETURNING id`,
        [`retired_${suffix}`],
      );
      retiredModId = mRes.rows[0].id;

      const rfRes = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.feature_catalog (module_id, feature_key, display_name, description, value_type, is_active)
         VALUES ($1, $2, 'Retired Mod Feature', 'Under retired module', 'BOOLEAN', TRUE) RETURNING id`,
        [retiredModId, `retired_${suffix}.active_flag`],
      );
      retiredModFeatId = rfRes.rows[0].id;

      const ifRes = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.feature_catalog (module_id, feature_key, display_name, description, value_type, is_active)
         VALUES ($1, $2, 'Inactive HRMS Feature', 'Inactive', 'BOOLEAN', FALSE) RETURNING id`,
        [hrmsModuleId, `hrms.inactive_${suffix}`],
      );
      inactiveFeatId = ifRes.rows[0].id;

      const pRes = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.plans (plan_code, version, name, description, plan_kind, default_seat_limit, tenant_id, is_active)
         VALUES ($1, 1, 'Consistency Plan', 'Test', 'BUNDLE', 10, NULL, TRUE) RETURNING id`,
        [`consistency-plan-${suffix}`],
      );
      consistencyPlanId = pRes.rows[0].id;

      await migratorPool.query(
        `INSERT INTO public.plan_modules (plan_id, module_id, seat_limit) VALUES ($1, $2, 10), ($1, $3, 10)`,
        [consistencyPlanId, hrmsModuleId, retiredModId],
      );
      await migratorPool.query(
        `INSERT INTO public.plan_features (plan_id, feature_id, enabled) VALUES ($1, $2, TRUE), ($1, $3, TRUE), ($1, $4, TRUE)`,
        [consistencyPlanId, dirFeatureId, retiredModFeatId, inactiveFeatId],
      );

      // 1. Pagination remains accurate
      const pageRes = await request(app.getHttpServer())
        .get('/api/v1/catalog/modules?limit=1&offset=0')
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      expect(pageRes.body.data.limit).toBe(1);
      expect(pageRes.body.data.offset).toBe(0);
      expect(pageRes.body.data.items).toHaveLength(1);
      expect(pageRes.body.data.total).toBeGreaterThan(1);

      // 2. Active features under active modules are returned; inactive-module and inactive features are excluded
      const featRes = await request(app.getHttpServer())
        .get('/api/v1/catalog/features?limit=100&offset=0')
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      const featKeys = featRes.body.data.items.map((f: { featureKey: string }) => f.featureKey);
      expect(featKeys).toContain('hrms.employee_directory');
      expect(featKeys).not.toContain(`retired_${suffix}.active_flag`);
      expect(featKeys).not.toContain(`hrms.inactive_${suffix}`);

      // 3. Plan details exclude inactive/retired modules and inactive/retired-module features
      const planRes = await request(app.getHttpServer())
        .get(`/api/v1/catalog/plans/${consistencyPlanId}`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      const planModKeys = planRes.body.data.modules.map((m: { moduleKey: string }) => m.moduleKey);
      const planFeatKeys = planRes.body.data.features.map((f: { featureKey: string }) => f.featureKey);
      expect(planModKeys).toEqual(['hrms']);
      expect(planFeatKeys).toEqual(['hrms.employee_directory']);

      // 4. Workspace entitlements response excludes inactive catalog features
      const wsRes = await request(app.getHttpServer())
        .get('/api/v1/workspace/entitlements')
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      const wsFeatKeys = Object.keys(wsRes.body.data.features);
      expect(wsFeatKeys).toContain('hrms.employee_directory');
      expect(wsFeatKeys).not.toContain(`retired_${suffix}.active_flag`);
      expect(wsFeatKeys).not.toContain(`hrms.inactive_${suffix}`);
    } finally {
      if (consistencyPlanId) {
        await migratorPool.query(`DELETE FROM public.plan_features WHERE plan_id = $1`, [consistencyPlanId]);
        await migratorPool.query(`DELETE FROM public.plan_modules WHERE plan_id = $1`, [consistencyPlanId]);
        await migratorPool.query(`DELETE FROM public.plans WHERE id = $1`, [consistencyPlanId]);
      }
      if (retiredModFeatId || inactiveFeatId) {
        await migratorPool.query(
          `DELETE FROM public.feature_catalog WHERE id = ANY($1::uuid[])`,
          [[retiredModFeatId, inactiveFeatId].filter(Boolean)],
        );
      }
      if (retiredModId) {
        await migratorPool.query(`DELETE FROM public.module_catalog WHERE id = $1`, [retiredModId]);
      }
    }
  });
});
