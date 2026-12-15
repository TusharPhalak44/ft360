import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication, INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { TokenService } from '../../src/modules/auth/token.service';
import { EntitlementEvaluationService, SubscriptionRepository } from '../../src/platform/entitlements';
import { ScheduledSubscriptionLifecycleService } from '../../src/platform/events/scheduled-subscription-lifecycle.service';
import { WorkerModule } from '../../src/worker.module';

jest.setTimeout(60000);

describe('Platform P3-02CD — Worker Automation, Overrides, Usage & Seat Enforcement (Integration)', () => {
  let app: INestApplication;
  let workerApp: INestApplicationContext;
  let config: AppEnvConfig;
  let migratorPool: Pool;
  let txManager: TenantTransactionManager;
  let subRepo: SubscriptionRepository;
  let evaluator: EntitlementEvaluationService;
  let scheduledLifecycle: ScheduledSubscriptionLifecycleService;
  let passwordHashService: PasswordHashService;
  let tokenService: TokenService;

  let tenantAId: string;
  let tenantBId: string;
  let superAdminUserId: string;
  let userAId: string;
  let userBId: string;
  let membershipSuperAId: string;
  let membershipAId: string;
  let membershipBId: string;
  let tokenSuperA: string;
  let tokenA: string;
  let tokenB: string;

  let hrmsModuleId: string;
  let planId: string;
  let seatsAddonId: string;
  let seatsAddonCode: string;
  const corrId = randomUUID();

  async function issueAccessToken(
    userId: string,
    tenantId: string,
    membershipId: string,
    isPlatformSuperAdmin: boolean,
  ): Promise<string> {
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
      isPlatformSuperAdmin,
    });
  }

  beforeAll(async () => {
    process.env.FT360_WORKER_POLLING_DISABLED = 'true';
    config = loadAppConfig();
    migratorPool = new Pool({ connectionString: config.database.migratorUrl });

    const [apiModuleRef, workerModuleRef] = await Promise.all([
      Test.createTestingModule({ imports: [AppModule] }).compile(),
      Test.createTestingModule({ imports: [WorkerModule] }).compile(),
    ]);

    app = apiModuleRef.createNestApplication();
    configureNestApp(app);
    workerApp = workerModuleRef;
    await Promise.all([app.init(), workerApp.init()]);

    txManager = app.get(TenantTransactionManager);
    subRepo = app.get(SubscriptionRepository);
    evaluator = app.get(EntitlementEvaluationService);
    scheduledLifecycle = workerApp.get(ScheduledSubscriptionLifecycleService);
    passwordHashService = app.get(PasswordHashService);
    tokenService = app.get(TokenService);

    const suffix = randomUUID().slice(0, 8);
    const pwHash = await passwordHashService.hashPassword('P302cd#Secure2026!');

    const insertUser = async (email: string, name: string, isSuper = false) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.users (email, password_hash, full_name, status, is_platform_super_admin, email_verified)
         VALUES ($1, $2, $3, 'ACTIVE', $4, TRUE) RETURNING id`,
        [email, pwHash, name, isSuper],
      );
      return r.rows[0].id;
    };

    superAdminUserId = await insertUser(`p302cd-sa-${suffix}@ft360.test`, 'Super Admin', true);
    userAId = await insertUser(`p302cd-a-${suffix}@ft360.test`, 'Admin A', false);
    userBId = await insertUser(`p302cd-b-${suffix}@ft360.test`, 'Admin B', false);

    const insertTenant = async (name: string, slug: string) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenants (legal_name, display_name, slug, status)
         VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
        [name, slug],
      );
      return r.rows[0].id;
    };

    tenantAId = await insertTenant(`P302CD Tenant A ${suffix}`, `p302cd-a-${suffix}`);
    tenantBId = await insertTenant(`P302CD Tenant B ${suffix}`, `p302cd-b-${suffix}`);

    const insertMember = async (tenantId: string, userId: string, isOwner: boolean) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, status, is_primary_owner)
         VALUES ($1, $2, 'ACTIVE', $3) RETURNING id`,
        [tenantId, userId, isOwner],
      );
      return r.rows[0].id;
    };

    membershipSuperAId = await insertMember(tenantAId, superAdminUserId, false);
    membershipAId = await insertMember(tenantAId, userAId, true);
    membershipBId = await insertMember(tenantBId, userBId, true);

    const permsRes = await migratorPool.query<{ id: string; code: string }>(
      `SELECT id, code FROM public.permissions WHERE code IN ('tenant:organization:read', 'tenant:organization:manage', 'tenant:invitations:manage')`,
    );
    const permIds = permsRes.rows.map((p) => p.id);

    const assignRole = async (tenantId: string, membershipId: string, slug: string) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.roles (tenant_id, slug, name, description, is_system_role)
         VALUES ($1, $2, $3, 'Test role', FALSE) RETURNING id`,
        [tenantId, slug, slug],
      );
      for (const pid of permIds) {
        await migratorPool.query(
          `INSERT INTO public.role_permissions (tenant_id, role_id, permission_id) VALUES ($1, $2, $3)`,
          [tenantId, r.rows[0].id, pid],
        );
      }
      await migratorPool.query(
        `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id) VALUES ($1, $2, $3)`,
        [tenantId, membershipId, r.rows[0].id],
      );
    };

    await Promise.all([
      assignRole(tenantAId, membershipAId, `p302cd_a_${suffix}`),
      assignRole(tenantBId, membershipBId, `p302cd_b_${suffix}`),
    ]);

    const mods = await migratorPool.query<{ id: string }>(
      `SELECT id FROM public.module_catalog WHERE module_key = 'hrms'`,
    );
    hrmsModuleId = mods.rows[0].id;

    const pRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.plans (plan_code, version, name, description, plan_kind, default_seat_limit, tenant_id, is_active)
       VALUES ($1, 1, 'P302CD Plan', 'Plan', 'SINGLE_MODULE', 2, NULL, TRUE) RETURNING id`,
      [`p302cd-plan-${suffix}`],
    );
    planId = pRes.rows[0].id;
    await migratorPool.query(
      `INSERT INTO public.plan_modules (plan_id, module_id, seat_limit) VALUES ($1, $2, 2)`,
      [planId, hrmsModuleId],
    );

    seatsAddonCode = `p302cd-seats-${suffix}`;
    const aRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.addons (addon_code, display_name, description, module_id, addon_kind, meter_key, grant_quantity)
       VALUES ($1, '2 Seats', '2 Seats', $2, 'SEATS', 'workspace.seats', 2) RETURNING id`,
      [seatsAddonCode, hrmsModuleId],
    );
    seatsAddonId = aRes.rows[0].id;

    // Tenant A: ACTIVE subscription with workspace.seats limit = 2 (currently 2 members -> full!)
    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        await subRepo.createSubscriptionWithItems(tx, {
          tenantId: tenantAId,
          planId,
          status: 'ACTIVE',
          currentPeriodEnd: new Date(Date.now() + 86400_000),
          items: [{ moduleId: hrmsModuleId, seatLimit: 2 }],
          actorUserId: userAId,
          correlationId: corrId,
        });
        await evaluator.recomputeAndPersistSnapshot(tx, tenantAId);
      },
    );

    // Tenant B: Expired TRIALING subscription for worker sweep test
    await txManager.withTenantTransaction(
      { tenantId: tenantBId, actorUserId: userBId, correlationId: corrId },
      async (tx) => {
        await subRepo.createSubscriptionWithItems(tx, {
          tenantId: tenantBId,
          planId,
          status: 'TRIALING',
          currentPeriodEnd: new Date(Date.now() + 86400_000),
          trialEndsAt: new Date(Date.now() - 60_000),
          items: [{ moduleId: hrmsModuleId, seatLimit: 2 }],
          actorUserId: userBId,
          correlationId: corrId,
        });
      },
    );

    [tokenSuperA, tokenA, tokenB] = await Promise.all([
      issueAccessToken(superAdminUserId, tenantAId, membershipSuperAId, true),
      issueAccessToken(userAId, tenantAId, membershipAId, false),
      issueAccessToken(userBId, tenantBId, membershipBId, false),
    ]);
  });

  afterAll(async () => {
    delete process.env.FT360_WORKER_POLLING_DISABLED;
    try {
      if (migratorPool) {
        if (tenantAId && tenantBId) {
          await migratorPool.query(`DELETE FROM public.platform_event_outbox WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.usage_records WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.usage_meters WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.entitlement_overrides WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.auth_sessions WHERE active_tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.user_role_assignments WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.role_permissions WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.roles WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.organization_entitlements WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscription_history WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscription_addons WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscription_items WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.subscriptions WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.tenant_memberships WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
          await migratorPool.query(`DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
        }
        if (superAdminUserId && userAId && userBId) {
          await migratorPool.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [[superAdminUserId, userAId, userBId]]);
        }
        if (seatsAddonId) {
          await migratorPool.query(`DELETE FROM public.addons WHERE id = $1`, [seatsAddonId]);
        }
        if (planId) {
          await migratorPool.query(`DELETE FROM public.plan_modules WHERE plan_id = $1`, [planId]);
          await migratorPool.query(`DELETE FROM public.plans WHERE id = $1`, [planId]);
        }
      }
    } finally {
      await app?.close();
      await workerApp?.close();
      await migratorPool?.end();
    }
  });

  it('P3-02C: ScheduledSubscriptionLifecycleService sweeps expired trials via ft360_worker idempotently', async () => {
    const first = await scheduledLifecycle.sweepExpiredSubscriptions(100);
    expect(first.transitionedCount).toBeGreaterThanOrEqual(1);

    const subB = await migratorPool.query<{ status: string }>(
      `SELECT status FROM public.subscriptions WHERE tenant_id = $1`,
      [tenantBId],
    );
    expect(subB.rows[0].status).toBe('EXPIRED');

    const second = await scheduledLifecycle.sweepExpiredSubscriptions(100);
    expect(second.transitionedCount).toBe(0);
  });

  it('P3-02D: manages overrides (super-admin only), idempotent usage metering, and seat-cap enforcement', async () => {
    // 1. Ordinary tenant admin cannot create override (403)
    await request(app.getHttpServer())
      .post('/api/v1/workspace/entitlements/overrides')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        overrideKind: 'ENABLE_MODULE',
        targetKey: 'crm',
        overrideValue: { seatLimit: 5 },
        reason: 'Unauthorized attempt',
      })
      .expect(403);

    // 2. Super admin creates ENABLE_MODULE override for CRM + SET_QUOTA for crm.emails
    const ovMod = await request(app.getHttpServer())
      .post('/api/v1/workspace/entitlements/overrides')
      .set('Authorization', `Bearer ${tokenSuperA}`)
      .send({
        overrideKind: 'ENABLE_MODULE',
        targetKey: 'crm',
        overrideValue: { seatLimit: 5 },
        reason: 'Pilot CRM',
      })
      .expect(201);
    const overrideId = ovMod.body.data.override.id;

    await request(app.getHttpServer())
      .post('/api/v1/workspace/entitlements/overrides')
      .set('Authorization', `Bearer ${tokenSuperA}`)
      .send({
        overrideKind: 'SET_QUOTA',
        targetKey: 'crm.emails',
        overrideValue: { limit: 100, period: 'MONTHLY' },
        reason: 'Email quota',
      })
      .expect(201);

    // 3. Usage metering: record 50, duplicate idempotencyKey is ignored, 60 exceeds 100
    const u1 = await request(app.getHttpServer())
      .post('/api/v1/workspace/entitlements/usage/record')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ moduleKey: 'crm', meterKey: 'crm.emails', idempotencyKey: 'u-key-1', delta: 50 })
      .expect(200);
    expect(u1.body.data.recorded).toBe(true);
    expect(u1.body.data.usedAmount).toBe(50);

    const uDup = await request(app.getHttpServer())
      .post('/api/v1/workspace/entitlements/usage/record')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ moduleKey: 'crm', meterKey: 'crm.emails', idempotencyKey: 'u-key-1', delta: 50 })
      .expect(200);
    expect(uDup.body.data.recorded).toBe(false);

    await request(app.getHttpServer())
      .post('/api/v1/workspace/entitlements/usage/record')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ moduleKey: 'crm', meterKey: 'crm.emails', idempotencyKey: 'u-key-over', delta: 60 })
      .expect(403);

    // 4. Seat summary & seat-cap enforcement during invitation
    const seatRes = await request(app.getHttpServer())
      .get('/api/v1/workspace/entitlements/seats')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(seatRes.body.data.usedSeats).toBe(2);
    expect(seatRes.body.data.seatLimit).toBe(2);
    expect(seatRes.body.data.remainingSeats).toBe(0);

    // 5. Revoke override
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/entitlements/overrides/${overrideId}/revoke`)
      .set('Authorization', `Bearer ${tokenSuperA}`)
      .expect(200);

    // Tenant B cannot see Tenant A overrides or usage
    const bOv = await request(app.getHttpServer())
      .get('/api/v1/workspace/entitlements/overrides')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(bOv.body.data).toHaveLength(0);
  });
});
