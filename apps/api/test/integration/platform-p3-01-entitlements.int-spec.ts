import { createHash, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { AppModule } from '../../src/app.module';
import { loadAppConfig, loadWorkerDatabaseConfig, type AppEnvConfig } from '../../src/config/env.config';
import { DatabasePoolService } from '../../src/database/database-pool.service';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { WorkerDatabasePoolService } from '../../src/database/worker-database-pool.service';
import {
  CatalogRepository,
  EntitlementEvaluationService,
  SubscriptionRepository,
} from '../../src/platform/entitlements';
import { WorkerModule } from '../../src/worker.module';

jest.setTimeout(60000);

describe('Platform P3-01 — Catalog, Subscriptions, Entitlements & Security (Integration)', () => {
  let apiApp: INestApplicationContext;
  let workerApp: INestApplicationContext;
  let config: AppEnvConfig;
  let migratorPool: Pool;
  let workerPool: WorkerDatabasePoolService;

  let dbPool: DatabasePoolService;
  let txManager: TenantTransactionManager;
  let catalogRepo: CatalogRepository;
  let subRepo: SubscriptionRepository;
  let evaluator: EntitlementEvaluationService;

  let tenantAId: string;
  let tenantBId: string;
  let userAId: string;
  let userBId: string;
  let testPlanId: string;
  let testAddonId: string;
  let hrmsModuleId: string;
  let crmModuleId: string;
  const corrId = randomUUID();

  beforeAll(async () => {
    process.env.FT360_WORKER_POLLING_DISABLED = 'true';
    config = loadAppConfig();
    migratorPool = new Pool({ connectionString: config.database.migratorUrl });

    const [apiModuleRef, workerModuleRef] = await Promise.all([
      Test.createTestingModule({ imports: [AppModule] }).compile(),
      Test.createTestingModule({ imports: [WorkerModule] }).compile(),
    ]);

    apiApp = apiModuleRef;
    workerApp = workerModuleRef;
    await apiApp.init();
    await workerApp.init();

    dbPool = apiApp.get(DatabasePoolService);
    txManager = apiApp.get(TenantTransactionManager);
    catalogRepo = apiApp.get(CatalogRepository);
    subRepo = apiApp.get(SubscriptionRepository);
    evaluator = apiApp.get(EntitlementEvaluationService);
    workerPool = workerApp.get(WorkerDatabasePoolService);

    const suffix = randomUUID().slice(0, 8);
    const uA = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash, full_name, status, email_verified)
       VALUES ($1, 'hash', 'P3 User A', 'ACTIVE', TRUE) RETURNING id`,
      [`p3-a-${suffix}@ft360.test`],
    );
    const uB = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash, full_name, status, email_verified)
       VALUES ($1, 'hash', 'P3 User B', 'ACTIVE', TRUE) RETURNING id`,
      [`p3-b-${suffix}@ft360.test`],
    );
    userAId = uA.rows[0].id;
    userBId = uB.rows[0].id;

    const tA = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenants (legal_name, display_name, slug, status)
       VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
      [`P3 Tenant A ${suffix}`, `p3-a-${suffix}`],
    );
    const tB = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenants (legal_name, display_name, slug, status)
       VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
      [`P3 Tenant B ${suffix}`, `p3-b-${suffix}`],
    );
    tenantAId = tA.rows[0].id;
    tenantBId = tB.rows[0].id;

    const mods = await migratorPool.query<{ id: string; module_key: string }>(
      `SELECT id, module_key FROM public.module_catalog WHERE module_key IN ('hrms', 'crm')`,
    );
    hrmsModuleId = mods.rows.find((m) => m.module_key === 'hrms')!.id;
    crmModuleId = mods.rows.find((m) => m.module_key === 'crm')!.id;

    const pRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.plans (plan_code, version, name, description, plan_kind, default_seat_limit)
       VALUES ($1, 1, 'P3 Test Bundle', 'Test', 'BUNDLE', 25) RETURNING id`,
      [`p3-test-bundle-${suffix}`],
    );
    testPlanId = pRes.rows[0].id;

    await migratorPool.query(
      `INSERT INTO public.plan_modules (plan_id, module_id, seat_limit) VALUES ($1, $2, 10), ($1, $3, 15)`,
      [testPlanId, hrmsModuleId, crmModuleId],
    );

    const aRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.addons (addon_code, display_name, description, module_id, addon_kind, meter_key, grant_quantity)
       VALUES ($1, 'Extra Seats', 'Seats', $2, 'SEATS', 'workspace.seats', 5) RETURNING id`,
      [`p3-addon-${suffix}`, hrmsModuleId],
    );
    testAddonId = aRes.rows[0].id;
  });

  afterAll(async () => {
    delete process.env.FT360_WORKER_POLLING_DISABLED;
    if (migratorPool) {
      if (tenantAId && tenantBId) {
        await migratorPool.query(`DELETE FROM public.subscription_history WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
        await migratorPool.query(`DELETE FROM public.subscription_addons WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
        await migratorPool.query(`DELETE FROM public.subscription_items WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
        await migratorPool.query(`DELETE FROM public.subscriptions WHERE tenant_id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
        await migratorPool.query(`DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`, [[tenantAId, tenantBId]]);
      }
      if (userAId && userBId) {
        await migratorPool.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [[userAId, userBId]]);
      }
      if (testAddonId) {
        await migratorPool.query(`DELETE FROM public.addons WHERE id = $1`, [testAddonId]);
      }
      if (testPlanId) {
        await migratorPool.query(`DELETE FROM public.plan_modules WHERE plan_id = $1`, [testPlanId]);
        await migratorPool.query(`DELETE FROM public.plans WHERE id = $1`, [testPlanId]);
      }
    }
    await apiApp?.close();
    await workerApp?.close();
    await migratorPool?.end();
  });

  it('allows reading global catalog without tenant context and blocks ft360_app catalog mutations', async () => {
    const modules = await catalogRepo.listActiveModules();
    expect(modules.some((m) => m.moduleKey === 'core')).toBe(true);
    expect(modules.some((m) => m.moduleKey === 'hrms')).toBe(true);

    const plans = await catalogRepo.listActivePlans();
    expect(plans.some((p) => p.id === testPlanId)).toBe(true);

    await expect(
      dbPool.queryUnscoped(
        `INSERT INTO public.module_catalog (module_key, display_name, description) VALUES ('rogue_mod', 'Rogue', 'X')`,
      ),
    ).rejects.toThrow(/row-level security policy/i);

    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        await expect(
          tx.query(`UPDATE public.plans SET price_cents = 0 WHERE id = $1`, [testPlanId]),
        ).resolves.toHaveProperty('rowCount', 0);
      },
    );

    // Prevent deleting referenced catalog rows (ON DELETE RESTRICT)
    await expect(
      migratorPool.query(`DELETE FROM public.module_catalog WHERE id = $1`, [hrmsModuleId]),
    ).rejects.toThrow(/foreign key constraint/i);
  });

  it('isolates subscriptions and entitlements by tenant (FORCE RLS) and supports partial cancellation + overrides', async () => {
    const periodEnd = new Date(Date.now() + 30 * 86400 * 1000);
    const sub = await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        const created = await subRepo.createSubscriptionWithItems(tx, {
          tenantId: tenantAId,
          planId: testPlanId,
          status: 'ACTIVE',
          currentPeriodEnd: periodEnd,
          items: [{ moduleId: hrmsModuleId, seatLimit: 10 }, { moduleId: crmModuleId, seatLimit: 15 }],
          actorUserId: userAId,
          correlationId: corrId,
        });
        await evaluator.recomputeAndPersistSnapshot(tx, tenantAId);
        return created;
      },
    );

    // Tenant B cannot read Tenant A subscription or entitlements
    await txManager.withTenantTransaction(
      { tenantId: tenantBId, actorUserId: userBId, correlationId: corrId },
      async (tx) => {
        expect(await subRepo.getActiveSubscription(tx, tenantAId)).toBeNull();
        expect(await subRepo.getStoredEntitlementSnapshot(tx, tenantAId)).toBeNull();
      },
    );

    // Partial cancellation: cancel CRM only; HRMS stays ACTIVE
    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        const cancelled = await subRepo.cancelSubscriptionItem(tx, tenantAId, sub.id, crmModuleId, true);
        expect(cancelled).toBe(true);
        await evaluator.recomputeAndPersistSnapshot(tx, tenantAId);
        await evaluator.invalidateCache(tenantAId);

        expect(await evaluator.isModuleEntitled(tx, tenantAId, 'hrms')).toBe(true);
        expect(await evaluator.isModuleEntitled(tx, tenantAId, 'crm')).toBe(false);
      },
    );

    // Optimistic locking rejects stale version updates
    await expect(
      txManager.withTenantTransaction(
        { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
        async (tx) =>
          subRepo.updateSubscriptionOptimistic(tx, {
            tenantId: tenantAId,
            subscriptionId: sub.id,
            expectedVersion: 999,
            status: 'CANCELLED',
            correlationId: corrId,
            eventType: 'TEST_CONFLICT',
          }),
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('enforces idempotent billing_events, restricts billing_events from ft360_app, and restricts worker sweep to ft360_worker', async () => {
    const extId = `evt-${randomUUID()}`;
    const payloadHash = createHash('sha256').update(extId).digest('hex');

    // Tenant ft360_app cannot insert into platform-controlled billing_events
    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        await expect(
          subRepo.recordBillingEventIdempotent(tx, {
            provider: 'stripe',
            externalEventId: extId,
            tenantId: tenantAId,
            eventType: 'invoice.paid',
            payloadHash,
            payload: {},
          }),
        ).rejects.toThrow(/row-level security policy/i);
      },
    );

    // Platform super-admin / migrator records billing_event idempotently
    const first = await subRepo.recordBillingEventIdempotent(
      { query: (sql, params) => migratorPool.query(sql, [...(params ?? [])]) },
      { provider: 'stripe', externalEventId: extId, tenantId: tenantAId, eventType: 'invoice.paid', payloadHash, payload: { ok: true } },
    );
    const second = await subRepo.recordBillingEventIdempotent(
      { query: (sql, params) => migratorPool.query(sql, [...(params ?? [])]) },
      { provider: 'stripe', externalEventId: extId, tenantId: tenantAId, eventType: 'invoice.paid', payloadHash, payload: { ok: true } },
    );
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.id).toBe(first.id);

    // Worker sweep rejects ft360_app and succeeds as ft360_worker
    await expect(
      dbPool.queryUnscoped(`SELECT public.fn_worker_sweep_expired_subscriptions(10)`),
    ).rejects.toThrow(/permission denied for function/i);

    expect(loadWorkerDatabaseConfig().expectedRole).toBe('ft360_worker');
    const workerSweep = await workerPool.queryWorker<{ cnt: number }>(
      `SELECT public.fn_worker_sweep_expired_subscriptions(10) AS cnt`,
    );
    expect(workerSweep.rows[0].cnt).toBeGreaterThanOrEqual(0);
  });

  it('rejects stale Redis cache after entitlement update and enforces trial expiry before worker sweep', async () => {
    // 1. Prime Tenant A snapshot + Redis cache while HRMS is active
    const beforeSnap = await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => evaluator.getEffectiveEntitlements(tx, tenantAId),
    );
    expect(beforeSnap.modules.hrms?.enabled).toBe(true);
    const vBefore = beforeSnap.entitlementVersion;

    // 2. Mutate subscription via executeEntitlementMutation WITHOUT invalidating Redis
    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        const sub = await subRepo.getActiveSubscription(tx, tenantAId);
        expect(sub).not.toBeNull();
        await evaluator.executeEntitlementMutation(tx, tenantAId, async () => {
          await subRepo.cancelSubscriptionItem(tx, tenantAId, sub!.id, hrmsModuleId, true);
        });
      },
    );

    // 3. Read without invalidateCache: PG version bumped, so stale Redis entry MUST NOT grant HRMS
    const afterSnap = await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => evaluator.getEffectiveEntitlements(tx, tenantAId),
    );
    expect(afterSnap.entitlementVersion).toBeGreaterThan(vBefore);
    expect(afterSnap.modules.hrms?.enabled).toBe(false);

    // 4. Tenant B creates an expired TRIALING subscription; getEffectiveEntitlements denies access even before worker sweep
    const pastTrialEnd = new Date(Date.now() - 60_000);
    await txManager.withTenantTransaction(
      { tenantId: tenantBId, actorUserId: userBId, correlationId: corrId },
      async (tx) => {
        await subRepo.createSubscriptionWithItems(tx, {
          tenantId: tenantBId,
          planId: testPlanId,
          status: 'TRIALING',
          currentPeriodEnd: new Date(Date.now() + 86400_000),
          trialEndsAt: pastTrialEnd,
          items: [{ moduleId: hrmsModuleId, seatLimit: 5 }],
          actorUserId: userBId,
          correlationId: corrId,
        });
        await evaluator.recomputeAndPersistSnapshot(tx, tenantBId);
        const snapB = await evaluator.getEffectiveEntitlements(tx, tenantBId);
        expect(snapB.tenantId).toBe(tenantBId);
        expect(snapB.subscriptionStatus).toBe('EXPIRED');
        expect(snapB.modules.hrms?.enabled).toBe(false);
      },
    );
  });
});
