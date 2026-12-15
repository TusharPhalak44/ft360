import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureNestApp } from '../../src/bootstrap';
import { loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { PasswordHashService } from '../../src/modules/auth/password-hash.service';
import { TokenService } from '../../src/modules/auth/token.service';
import { SubscriptionLifecycleService } from '../../src/platform/entitlements';

jest.setTimeout(60000);

describe('Platform P3-02B — Subscription Lifecycle APIs, Events & Security (Integration)', () => {
  let app: INestApplication;
  let config: AppEnvConfig;
  let migratorPool: Pool;
  let txManager: TenantTransactionManager;
  let lifecycleService: SubscriptionLifecycleService;
  let passwordHashService: PasswordHashService;
  let tokenService: TokenService;

  let tenantAId: string;
  let tenantBId: string;
  let userAId: string;
  let userAReadOnlyId: string;
  let userBId: string;
  let membershipAId: string;
  let membershipAReadOnlyId: string;
  let membershipBId: string;
  let tokenA: string;
  let tokenAReadOnly: string;
  let tokenB: string;

  let hrmsModuleId: string;
  let crmModuleId: string;
  let planStarterId: string;
  let planGrowthId: string;
  let addonCode: string;
  let addonId: string;
  let subscriptionAId: string;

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
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureNestApp(app);
    await app.init();

    txManager = app.get(TenantTransactionManager);
    lifecycleService = app.get(SubscriptionLifecycleService);
    passwordHashService = app.get(PasswordHashService);
    tokenService = app.get(TokenService);

    const suffix = randomUUID().slice(0, 8);
    const pwHash = await passwordHashService.hashPassword('P302b#Secure2026!');

    const insertUser = async (email: string, name: string) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.users (email, password_hash, full_name, status, email_verified)
         VALUES ($1, $2, $3, 'ACTIVE', TRUE) RETURNING id`,
        [email, pwHash, name],
      );
      return r.rows[0].id;
    };

    userAId = await insertUser(`p302b-a-${suffix}@ft360.test`, 'Owner A');
    userAReadOnlyId = await insertUser(`p302b-ro-${suffix}@ft360.test`, 'Reader A');
    userBId = await insertUser(`p302b-b-${suffix}@ft360.test`, 'Owner B');

    const insertTenant = async (name: string, slug: string) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenants (legal_name, display_name, slug, status)
         VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
        [name, slug],
      );
      return r.rows[0].id;
    };

    tenantAId = await insertTenant(`P302B Tenant A ${suffix}`, `p302b-a-${suffix}`);
    tenantBId = await insertTenant(`P302B Tenant B ${suffix}`, `p302b-b-${suffix}`);

    const insertMember = async (tenantId: string, userId: string, isOwner: boolean) => {
      const r = await migratorPool.query<{ id: string }>(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, status, is_primary_owner)
         VALUES ($1, $2, 'ACTIVE', $3) RETURNING id`,
        [tenantId, userId, isOwner],
      );
      return r.rows[0].id;
    };

    membershipAId = await insertMember(tenantAId, userAId, true);
    membershipAReadOnlyId = await insertMember(tenantAId, userAReadOnlyId, false);
    membershipBId = await insertMember(tenantBId, userBId, true);

    const permsRes = await migratorPool.query<{ id: string; code: string }>(
      `SELECT id, code FROM public.permissions WHERE code IN ('tenant:organization:read', 'tenant:organization:manage')`,
    );
    const readPermId = permsRes.rows.find((p) => p.code === 'tenant:organization:read')!.id;
    const managePermId = permsRes.rows.find((p) => p.code === 'tenant:organization:manage')!.id;

    const createRoleWithPerms = async (tenantId: string, slug: string, permIds: string[]) => {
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
      return r.rows[0].id;
    };

    const roleManageA = await createRoleWithPerms(tenantAId, `p302b_mgr_${suffix}`, [readPermId, managePermId]);
    const roleReadA = await createRoleWithPerms(tenantAId, `p302b_ro_${suffix}`, [readPermId]);
    const roleManageB = await createRoleWithPerms(tenantBId, `p302b_mgr_${suffix}`, [readPermId, managePermId]);

    await migratorPool.query(
      `INSERT INTO public.user_role_assignments (tenant_id, membership_id, role_id)
       VALUES ($1, $2, $3), ($1, $4, $5), ($6, $7, $8)`,
      [tenantAId, membershipAId, roleManageA, membershipAReadOnlyId, roleReadA, tenantBId, membershipBId, roleManageB],
    );

    const mods = await migratorPool.query<{ id: string; module_key: string }>(
      `SELECT id, module_key FROM public.module_catalog WHERE module_key IN ('hrms', 'crm')`,
    );
    hrmsModuleId = mods.rows.find((m) => m.module_key === 'hrms')!.id;
    crmModuleId = mods.rows.find((m) => m.module_key === 'crm')!.id;

    const p1 = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.plans (plan_code, version, name, description, plan_kind, billing_interval, trial_days, default_seat_limit, tenant_id, is_active)
       VALUES ($1, 1, 'Starter', 'Starter', 'SINGLE_MODULE', 'MONTHLY', 14, 10, NULL, TRUE) RETURNING id`,
      [`p302b-starter-${suffix}`],
    );
    const p2 = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.plans (plan_code, version, name, description, plan_kind, billing_interval, trial_days, default_seat_limit, tenant_id, is_active)
       VALUES ($1, 1, 'Growth', 'Growth', 'BUNDLE', 'ANNUAL', 14, 50, NULL, TRUE) RETURNING id`,
      [`p302b-growth-${suffix}`],
    );
    planStarterId = p1.rows[0].id;
    planGrowthId = p2.rows[0].id;

    await migratorPool.query(
      `INSERT INTO public.plan_modules (plan_id, module_id, seat_limit) VALUES ($1, $2, 10), ($3, $2, 50), ($3, $4, 50)`,
      [planStarterId, hrmsModuleId, planGrowthId, crmModuleId],
    );

    addonCode = `p302b-seats-${suffix}`;
    const aRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.addons (addon_code, display_name, description, module_id, addon_kind, meter_key, grant_quantity)
       VALUES ($1, 'Extra Seats', 'Extra seats', $2, 'SEATS', 'workspace.seats', 10) RETURNING id`,
      [addonCode, hrmsModuleId],
    );
    addonId = aRes.rows[0].id;

    [tokenA, tokenAReadOnly, tokenB] = await Promise.all([
      issueAccessToken(userAId, tenantAId, membershipAId),
      issueAccessToken(userAReadOnlyId, tenantAId, membershipAReadOnlyId),
      issueAccessToken(userBId, tenantBId, membershipBId),
    ]);
  });

  afterAll(async () => {
    try {
      if (migratorPool) {
        if (tenantAId && tenantBId) {
          await migratorPool.query(`DELETE FROM public.platform_event_outbox WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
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
        if (userAId && userAReadOnlyId && userBId) {
          await migratorPool.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [[userAId, userAReadOnlyId, userBId]]);
        }
        if (addonId) {
          await migratorPool.query(`DELETE FROM public.addons WHERE id = $1`, [addonId]);
        }
        if (planStarterId && planGrowthId) {
          await migratorPool.query(`DELETE FROM public.plan_modules WHERE plan_id = ANY($1::uuid[])`, [[planStarterId, planGrowthId]]);
          await migratorPool.query(`DELETE FROM public.plans WHERE id = ANY($1::uuid[])`, [[planStarterId, planGrowthId]]);
        }
      }
    } finally {
      await app?.close();
      await migratorPool?.end();
    }
  });

  it('executes full subscription lifecycle (create trial -> activate -> upgrade -> renew -> partial cancel -> downgrade -> suspend -> reactivate) with transactional history and outbox events', async () => {
    // 0. Read-only member cannot mutate subscriptions (403 RBAC)
    await request(app.getHttpServer())
      .post('/api/v1/workspace/subscriptions')
      .set('Authorization', `Bearer ${tokenAReadOnly}`)
      .send({ planId: planStarterId, modules: [{ moduleKey: 'hrms', seatLimit: 10 }], startTrial: true })
      .expect(403);

    // 1. Create TRIALING subscription with HRMS only
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/workspace/subscriptions')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        planId: planStarterId,
        modules: [{ moduleKey: 'hrms', seatLimit: 10 }],
        startTrial: true,
        trialDays: 14,
        idempotencyKey: 'create-key-1',
      })
      .expect(201);

    subscriptionAId = createRes.body.data.subscription.id;
    let version = createRes.body.data.subscription.version;
    expect(createRes.body.data.subscription.status).toBe('TRIALING');
    expect(createRes.body.data.items).toHaveLength(1);
    expect(createRes.body.data.items[0].moduleKey).toBe('hrms');

    // 2. Activate
    const actRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/activate`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: version })
      .expect(200);
    version = actRes.body.data.subscription.version;
    expect(actRes.body.data.subscription.status).toBe('ACTIVE');

    // 3. Upgrade (Growth plan + CRM module + Extra Seats add-on)
    const upgRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/upgrade`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        expectedVersion: version,
        targetPlanId: planGrowthId,
        addModules: [{ moduleKey: 'crm', seatLimit: 25 }],
        addAddons: [{ addonCode, quantity: 2 }],
      })
      .expect(200);
    version = upgRes.body.data.subscription.version;
    expect(upgRes.body.data.items.some((i: { moduleKey: string }) => i.moduleKey === 'crm')).toBe(true);
    expect(upgRes.body.data.addons).toHaveLength(1);

    // 4. Stale version rejected with 409
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/renew`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: 1 })
      .expect(409);

    // 5. Renew (with idempotencyKey)
    const renewRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/renew`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: version, idempotencyKey: 'renew-int-1' })
      .expect(200);
    version = renewRes.body.data.subscription.version;

    // Duplicate renew returns idempotently without incrementing version
    const renewDup = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/renew`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: version, idempotencyKey: 'renew-int-1' })
      .expect(200);
    expect(renewDup.body.data.subscription.version).toBe(version);

    // 6. Partial cancellation: cancel CRM item only; HRMS remains enabled
    const crmItem = upgRes.body.data.items.find((i: { moduleKey: string }) => i.moduleKey === 'crm');
    await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/items/${crmItem.id}/cancel`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ immediate: true, reason: 'No longer need CRM' })
      .expect(200);

    const entAfterCrmCancel = await request(app.getHttpServer())
      .get('/api/v1/workspace/entitlements')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(entAfterCrmCancel.body.data.modules.hrms.enabled).toBe(true);
    expect(entAfterCrmCancel.body.data.modules.crm.enabled).toBe(false);

    // 7. Downgrade scheduled at period end
    const downRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/downgrade`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        expectedVersion: version,
        targetPlanId: planStarterId,
        effectiveAt: 'PERIOD_END',
      })
      .expect(200);
    version = downRes.body.data.subscription.version;
    expect(downRes.body.data.subscription.pendingPlanId).toBe(planStarterId);

    // 8. Suspend blocks HRMS; Reactivate restores HRMS
    const suspRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/suspend`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: version, reason: 'Billing review' })
      .expect(200);
    version = suspRes.body.data.subscription.version;
    expect(suspRes.body.data.subscription.status).toBe('SUSPENDED');

    const entSuspended = await request(app.getHttpServer())
      .get('/api/v1/workspace/entitlements')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(entSuspended.body.data.modules.hrms.enabled).toBe(false);

    const reactRes = await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/reactivate`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: version, reason: 'Review cleared' })
      .expect(200);
    version = reactRes.body.data.subscription.version;
    expect(reactRes.body.data.subscription.status).toBe('ACTIVE');

    // 9. Verify transactional outbox events & history persisted
    const outboxRes = await migratorPool.query<{ event_type: string }>(
      `SELECT event_type FROM public.platform_event_outbox WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [tenantAId],
    );
    const eventTypes = outboxRes.rows.map((r) => r.event_type);
    expect(eventTypes).toContain('platform.subscription.created.v1');
    expect(eventTypes).toContain('platform.subscription.activated.v1');
    expect(eventTypes).toContain('platform.subscription.upgraded.v1');
    expect(eventTypes).toContain('platform.subscription.renewed.v1');
    expect(eventTypes).toContain('platform.subscription.item_cancelled.v1');
    expect(eventTypes).toContain('platform.subscription.downgraded.v1');
    expect(eventTypes).toContain('platform.subscription.suspended.v1');
    expect(eventTypes).toContain('platform.subscription.reactivated.v1');
  });

  it('enforces cross-tenant isolation and blocks reactivation of expired subscriptions', async () => {
    // Tenant B cannot read or mutate Tenant A subscription
    await request(app.getHttpServer())
      .get(`/api/v1/workspace/subscriptions/${subscriptionAId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/suspend`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ expectedVersion: 1, reason: 'Cross-tenant attempt' })
      .expect(404);

    // Transition Tenant A subscription to EXPIRED via reusable service helper -> cannot reactivate
    const expiredRes = await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: randomUUID() },
      async (tx) =>
        lifecycleService.transitionExpiryOrGraceInTx(tx, {
          tenantId: tenantAId,
          subscriptionId: subscriptionAId,
          nextStatus: 'EXPIRED',
          correlationId: randomUUID(),
          reason: 'Worker expiry test',
        }),
    );
    expect(expiredRes.subscription.status).toBe('EXPIRED');

    await request(app.getHttpServer())
      .post(`/api/v1/workspace/subscriptions/${subscriptionAId}/reactivate`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expectedVersion: expiredRes.subscription.version, reason: 'Attempt reactivate expired' })
      .expect(409);
  });
});
