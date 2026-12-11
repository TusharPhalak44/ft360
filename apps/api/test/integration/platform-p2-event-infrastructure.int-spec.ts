import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { DOMAIN_EVENT_TYPES } from '@ft360/shared-types';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG, loadAppConfig, type AppEnvConfig } from '../../src/config/env.config';
import { DatabasePoolService } from '../../src/database/database-pool.service';
import { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import { WorkerDatabasePoolService } from '../../src/database/worker-database-pool.service';
import {
  ConsumerRegistry,
  EventDispatcher,
  IdempotencyRepository,
  OutboxRelayWorkerService,
  OutboxRepository,
  PlatformDomainEventPublisher,
  ScheduledInvitationExpiryService,
  WorkerOutboxRepository,
  type EventConsumer,
} from '../../src/platform/events';
import { WorkerModule } from '../../src/worker.module';

jest.setTimeout(60000);

describe('Platform P2 — Transactional Outbox, Worker, Idempotency & RLS (Integration)', () => {
  let apiApp: INestApplicationContext;
  let workerApp: INestApplicationContext;
  let config: AppEnvConfig;
  let migratorPool: Pool;

  let txManager: TenantTransactionManager;
  let dbPool: DatabasePoolService;
  let publisher: PlatformDomainEventPublisher;
  let outboxRepo: OutboxRepository;
  let workerOutboxRepo: WorkerOutboxRepository;
  let idempotencyRepo: IdempotencyRepository;
  let consumerRegistry: ConsumerRegistry;
  let dispatcher: EventDispatcher;
  let expiryService: ScheduledInvitationExpiryService;

  let tenantAId: string;
  let tenantBId: string;
  let userAId: string;
  let userBId: string;
  const corrId = randomUUID();
  const registeredTestConsumers: string[] = [];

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

    txManager = workerApp.get(TenantTransactionManager);
    dbPool = workerApp.get(DatabasePoolService);
    publisher = workerApp.get(PlatformDomainEventPublisher);
    outboxRepo = workerApp.get(OutboxRepository);
    workerOutboxRepo = workerApp.get(WorkerOutboxRepository);
    idempotencyRepo = workerApp.get(IdempotencyRepository);
    consumerRegistry = workerApp.get(ConsumerRegistry);
    dispatcher = workerApp.get(EventDispatcher);
    expiryService = workerApp.get(ScheduledInvitationExpiryService);

    const suffix = randomUUID().slice(0, 8);
    const uA = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash, full_name, status, email_verified)
       VALUES ($1, 'hash', 'P2 User A', 'ACTIVE', TRUE) RETURNING id`,
      [`p2-a-${suffix}@ft360.test`],
    );
    const uB = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash, full_name, status, email_verified)
       VALUES ($1, 'hash', 'P2 User B', 'ACTIVE', TRUE) RETURNING id`,
      [`p2-b-${suffix}@ft360.test`],
    );
    userAId = uA.rows[0].id;
    userBId = uB.rows[0].id;

    const tA = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenants (legal_name, display_name, slug, status)
       VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
      [`P2 Tenant A ${suffix}`, `p2-a-${suffix}`],
    );
    const tB = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenants (legal_name, display_name, slug, status)
       VALUES ($1, $1, $2, 'ACTIVE') RETURNING id`,
      [`P2 Tenant B ${suffix}`, `p2-b-${suffix}`],
    );
    tenantAId = tA.rows[0].id;
    tenantBId = tB.rows[0].id;
  });

  afterEach(() => {
    while (registeredTestConsumers.length > 0) {
      const name = registeredTestConsumers.pop()!;
      consumerRegistry.unregisterConsumer(name);
    }
  });

  afterAll(async () => {
    delete process.env.FT360_WORKER_POLLING_DISABLED;
    if (migratorPool && tenantAId && tenantBId) {
      await migratorPool.query(
        `DELETE FROM public.tenants WHERE id = ANY($1::uuid[])`,
        [[tenantAId, tenantBId]],
      );
      await migratorPool.query(
        `DELETE FROM public.users WHERE id = ANY($1::uuid[])`,
        [[userAId, userBId]],
      );
    }
    await apiApp?.close();
    await workerApp?.close();
    await migratorPool?.end();
  });

  it('separates HTTP API AppModule from background OutboxRelayWorkerService', () => {
    expect(() => apiApp.get(OutboxRelayWorkerService, { strict: false })).toThrow();
    expect(workerApp.get(OutboxRelayWorkerService)).toBeDefined();
    expect(apiApp.get(APP_CONFIG)).toBeDefined();
  });

  it('persists outbox events atomically on commit and rolls back on transaction failure', async () => {
    const committedEventId = randomUUID();
    const rolledBackEventId = randomUUID();

    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        const envelope = publisher.buildEnvelope({
          eventId: committedEventId,
          eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
          tenantId: tenantAId,
          aggregateType: 'platform_probe',
          aggregateId: 'commit-1',
          producerModule: 'platform-events',
          correlationId: corrId,
          payload: { probeId: 'commit-1', message: 'committed' },
        });
        await publisher.publishInTransaction(tx, envelope);
      },
    );

    await expect(
      txManager.withTenantTransaction(
        { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
        async (tx) => {
          const envelope = publisher.buildEnvelope({
            eventId: rolledBackEventId,
            eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
            tenantId: tenantAId,
            aggregateType: 'platform_probe',
            aggregateId: 'rollback-1',
            producerModule: 'platform-events',
            correlationId: corrId,
            payload: { probeId: 'rollback-1', message: 'rolled-back' },
          });
          await publisher.publishInTransaction(tx, envelope);
          throw new Error('Simulated domain failure');
        },
      ),
    ).rejects.toThrow('Simulated domain failure');

    const rows = await migratorPool.query<{ event_id: string }>(
      `SELECT event_id FROM public.platform_event_outbox WHERE event_id = ANY($1::uuid[])`,
      [[committedEventId, rolledBackEventId]],
    );
    expect(rows.rows.map((r) => r.event_id)).toEqual([committedEventId]);
  });

  it('enforces FORCE RLS tenant isolation on platform_event_outbox', async () => {
    const unscoped = await dbPool.queryUnscoped(
      `SELECT id FROM public.platform_event_outbox WHERE tenant_id = $1`,
      [tenantAId],
    );
    expect(unscoped.rows).toHaveLength(0);

    const crossTenant = await txManager.withTenantTransaction(
      { tenantId: tenantBId, actorUserId: userBId, correlationId: corrId },
      async (tx) => outboxRepo.listByTenant(tx, tenantAId, 20),
    );
    expect(crossTenant).toHaveLength(0);
  });

  it('prevents duplicate worker claims with FOR UPDATE SKIP LOCKED and supports lease recovery', async () => {
    await migratorPool.query(
      `DELETE FROM public.platform_event_outbox WHERE tenant_id = $1`,
      [tenantAId],
    );

    const eventIds = [randomUUID(), randomUUID()];
    await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) => {
        for (const eventId of eventIds) {
          await publisher.publishInTransaction(
            tx,
            publisher.buildEnvelope({
              eventId,
              eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
              tenantId: tenantAId,
              aggregateType: 'platform_probe',
              aggregateId: eventId,
              producerModule: 'platform-events',
              correlationId: corrId,
              payload: { probeId: eventId, message: 'claim-test' },
            }),
          );
        }
      },
    );

    const [claimA, claimB] = await Promise.all([
      workerOutboxRepo.claimBatch('worker-a', 1, 60),
      workerOutboxRepo.claimBatch('worker-b', 1, 60),
    ]);

    expect(claimA).toHaveLength(1);
    expect(claimB).toHaveLength(1);
    expect(claimA[0].id).not.toBe(claimB[0].id);

    await migratorPool.query(
      `UPDATE public.platform_event_outbox
          SET lease_expires_at = NOW() - interval '10 seconds'
        WHERE id = $1`,
      [claimA[0].id],
    );

    const reclaimed = await workerOutboxRepo.claimBatch('worker-recovery', 5, 60);
    expect(reclaimed.some((r) => r.id === claimA[0].id)).toBe(true);
  });

  it('handles consumer failure isolation, inbox idempotency, dead-lettering, and replay', async () => {
    await migratorPool.query(
      `DELETE FROM public.platform_event_outbox WHERE tenant_id = $1`,
      [tenantAId],
    );

    const eventId = randomUUID();
    const saved = await txManager.withTenantTransaction(
      { tenantId: tenantAId, actorUserId: userAId, correlationId: corrId },
      async (tx) =>
        publisher.publishInTransaction(
          tx,
          publisher.buildEnvelope({
            eventId,
            eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
            tenantId: tenantAId,
            aggregateType: 'platform_probe',
            aggregateId: 'poison-1',
            producerModule: 'platform-events',
            correlationId: corrId,
            payload: { probeId: 'poison-1', message: 'retry-test' },
          }),
          { maxAttempts: 2 },
        ),
    );

    let failAlways = true;
    const flakyCalls: string[] = [];
    const steadyCalls: string[] = [];

    const flakyConsumer: EventConsumer = {
      consumerName: 'p2-flaky-consumer',
      subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
      handle: async (env) => {
        flakyCalls.push(env.eventId);
        if (failAlways) {
          throw new Error('simulated transient outage');
        }
      },
    };
    const steadyConsumer: EventConsumer = {
      consumerName: 'p2-steady-consumer',
      subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
      handle: async (env) => {
        steadyCalls.push(env.eventId);
      },
    };

    consumerRegistry.registerConsumer(flakyConsumer);
    consumerRegistry.registerConsumer(steadyConsumer);
    registeredTestConsumers.push(flakyConsumer.consumerName, steadyConsumer.consumerName);

    const attempt1 = await dispatcher.pollAndDispatchBatch('worker-retry-1', 10, 60);
    expect(attempt1[0].finalOutboxStatus).toBe('PENDING');
    expect(steadyCalls).toHaveLength(1);
    expect(flakyCalls).toHaveLength(1);

    await migratorPool.query(
      `UPDATE public.platform_event_outbox SET available_at = NOW() WHERE id = $1`,
      [saved.id],
    );

    const attempt2 = await dispatcher.pollAndDispatchBatch('worker-retry-2', 10, 60);
    expect(attempt2[0].finalOutboxStatus).toBe('DEAD_LETTERED');
    expect(steadyCalls).toHaveLength(1);
    expect(flakyCalls).toHaveLength(2);

    failAlways = false;
    const replayed = await workerOutboxRepo.replayEvent(saved.id);
    expect(replayed).toBe(true);

    const attempt3 = await dispatcher.pollAndDispatchBatch('worker-replay', 10, 60);
    expect(attempt3[0].finalOutboxStatus).toBe('PUBLISHED');
    expect(steadyCalls).toHaveLength(1);
    expect(flakyCalls).toHaveLength(3);
    expect(idempotencyRepo).toBeDefined();
  });

  it('enforces worker-only global invitation expiry (rejects ft360_app even with app.is_super_admin=true) and respects batching/idempotency', async () => {
    const roleARes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.roles (tenant_id, slug, name)
       VALUES ($1, $2, 'P2 Member A') RETURNING id`,
      [tenantAId, `p2-member-a-${randomUUID().slice(0, 6)}`],
    );
    const roleBRes = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.roles (tenant_id, slug, name)
       VALUES ($1, $2, 'P2 Member B') RETURNING id`,
      [tenantBId, `p2-member-b-${randomUUID().slice(0, 6)}`],
    );

    const makeHash = () => randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const staleA = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenant_invitations (
         tenant_id, invited_email, membership_type, target_role_id, token_hash,
         status, invited_by_user_id, created_at, expires_at
       ) VALUES ($1, $2, 'INTERNAL', $3, $4, 'PENDING', $5, NOW() - interval '3 hours', NOW() - interval '2 hours')
       RETURNING id`,
      [tenantAId, `stale-a-${randomUUID().slice(0, 6)}@ft360.test`, roleARes.rows[0].id, makeHash(), userAId],
    );
    const staleB = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenant_invitations (
         tenant_id, invited_email, membership_type, target_role_id, token_hash,
         status, invited_by_user_id, created_at, expires_at
       ) VALUES ($1, $2, 'INTERNAL', $3, $4, 'PENDING', $5, NOW() - interval '2 hours', NOW() - interval '1 hour')
       RETURNING id`,
      [tenantBId, `stale-b-${randomUUID().slice(0, 6)}@ft360.test`, roleBRes.rows[0].id, makeHash(), userBId],
    );
    const activeA = await migratorPool.query<{ id: string }>(
      `INSERT INTO public.tenant_invitations (
         tenant_id, invited_email, membership_type, target_role_id, token_hash,
         status, invited_by_user_id, created_at, expires_at
       ) VALUES ($1, $2, 'INTERNAL', $3, $4, 'PENDING', $5, NOW(), NOW() + interval '2 days')
       RETURNING id`,
      [tenantAId, `active-a-${randomUUID().slice(0, 6)}@ft360.test`, roleARes.rows[0].id, makeHash(), userAId],
    );

    // Test A: ft360_app cannot execute global expiry, even after setting app.is_super_admin = 'true'
    const appClient = await dbPool.connectClient();
    try {
      await expect(
        appClient.query(`SELECT public.fn_tenant_expire_stale_invitations(NULL, 50)`),
      ).rejects.toThrow(/PLATFORM_WORKER_ROLE_REQUIRED/);

      await appClient.query(`SELECT set_config('app.is_super_admin', 'true', false)`);
      await expect(
        appClient.query(`SELECT public.fn_tenant_expire_stale_invitations(NULL, 50)`),
      ).rejects.toThrow(/PLATFORM_WORKER_ROLE_REQUIRED/);
    } finally {
      await appClient.query(`RESET app.is_super_admin`).catch(() => {});
      appClient.release();
    }

    const beforeWorkerCheck = await migratorPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.tenant_invitations WHERE id = ANY($1::uuid[])`,
      [[staleA.rows[0].id, staleB.rows[0].id, activeA.rows[0].id]],
    );
    expect(beforeWorkerCheck.rows.every((r) => r.status === 'PENDING')).toBe(true);

    // Test B: ft360_worker executes global expiry with batching and idempotency
    const batchOne = await expiryService.expireStaleInvitations(1, null);
    expect(batchOne.expiredCount).toBe(1);

    const batchRest = await expiryService.expireStaleInvitations(50, null);
    expect(batchRest.expiredCount).toBeGreaterThanOrEqual(1);

    const idempotentRepeat = await expiryService.expireStaleInvitations(50, null);
    expect(idempotentRepeat.expiredCount).toBe(0);

    const afterWorkerCheck = await migratorPool.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.tenant_invitations WHERE id = ANY($1::uuid[])`,
      [[staleA.rows[0].id, staleB.rows[0].id, activeA.rows[0].id]],
    );
    const statusById = new Map(afterWorkerCheck.rows.map((r) => [r.id, r.status]));
    expect(statusById.get(staleA.rows[0].id)).toBe('EXPIRED');
    expect(statusById.get(staleB.rows[0].id)).toBe('EXPIRED');
    expect(statusById.get(activeA.rows[0].id)).toBe('PENDING');
  });

  it('prevents concurrent duplicate consumer execution and fences stale workers after inbox lease expiry', async () => {
    const eventId = randomUUID();
    const consumerName = `fenced-consumer-${randomUUID().slice(0, 6)}`;

    // 1. Two workers concurrently attempt to acquire the same consumer
    const [acqA, acqB] = await Promise.all([
      idempotencyRepo.beginConsumption(
        tenantAId,
        eventId,
        DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        consumerName,
        corrId,
        'worker-a',
        30,
      ),
      idempotencyRepo.beginConsumption(
        tenantAId,
        eventId,
        DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        consumerName,
        corrId,
        'worker-b',
        30,
      ),
    ]);

    const acquired = [acqA, acqB].filter((a) => a.state === 'ACQUIRED');
    const inProgress = [acqA, acqB].filter((a) => a.state === 'IN_PROGRESS');
    expect(acquired).toHaveLength(1);
    expect(inProgress).toHaveLength(1);
    const firstToken = acquired[0].leaseToken!;
    const firstWorker = acqA.state === 'ACQUIRED' ? 'worker-a' : 'worker-b';
    const secondWorker = firstWorker === 'worker-a' ? 'worker-b' : 'worker-a';

    // 2. Simulate first worker crashing / running beyond its lease (expire inbox lease)
    await migratorPool.query(
      `UPDATE public.platform_event_inbox
          SET lease_expires_at = NOW() - interval '5 seconds'
        WHERE event_id = $1 AND consumer_name = $2`,
      [eventId, consumerName],
    );

    // 3. Second worker recovers after inbox lease expiry and acquires a new leaseToken
    const recovered = await idempotencyRepo.beginConsumption(
      tenantAId,
      eventId,
      DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
      consumerName,
      corrId,
      secondWorker,
      30,
    );
    expect(recovered.state).toBe('ACQUIRED');
    expect(recovered.leaseToken).toBeTruthy();
    expect(recovered.leaseToken).not.toBe(firstToken);

    // 4. Stale first worker attempts completion & failure with old token -> both fenced (false)
    const staleComplete = await idempotencyRepo.completeConsumption(
      eventId,
      consumerName,
      firstWorker,
      firstToken,
    );
    expect(staleComplete).toBe(false);

    const staleFail = await idempotencyRepo.failConsumption(
      eventId,
      consumerName,
      firstWorker,
      firstToken,
      'STALE_ERR',
      'should be fenced',
    );
    expect(staleFail).toBe(false);

    // 5. Active second worker completes cleanly
    const activeComplete = await idempotencyRepo.completeConsumption(
      eventId,
      consumerName,
      secondWorker,
      recovered.leaseToken!,
    );
    expect(activeComplete).toBe(true);

    // 6. Previously completed consumer receiving the same event again is skipped (ALREADY_PROCESSED)
    const duplicateDelivery = await idempotencyRepo.beginConsumption(
      tenantAId,
      eventId,
      DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
      consumerName,
      corrId,
      'worker-c',
      30,
    );
    expect(duplicateDelivery).toEqual({
      state: 'ALREADY_PROCESSED',
      leaseToken: null,
    });
  });

  it('enforces genuine PostgreSQL role separation between ft360_app, ft360_worker, and ft360_migrator', async () => {
    const fakeId = randomUUID();

    // 1. WorkerDatabasePoolService connects strictly as ft360_worker (non-superuser, non-bypassrls)
    const workerPool = workerApp.get(WorkerDatabasePoolService);
    const workerProbe = await workerPool.verifyWorkerRole();
    expect(workerProbe.current_user).toBe('ft360_worker');
    expect(workerProbe.rolsuper).toBe(false);
    expect(workerProbe.rolbypassrls).toBe(false);

    // 2. AppModule does NOT expose WorkerOutboxRepository or WorkerDatabasePoolService
    expect(() => apiApp.get(WorkerOutboxRepository, { strict: false })).toThrow();
    expect(() => apiApp.get(WorkerDatabasePoolService, { strict: false })).toThrow();

    // 3. ft360_app cannot invoke any of the 7 worker-only routines (even with GUC impersonation!)
    const appClient = await dbPool.connectClient();
    try {
      await appClient.query(`SELECT set_config('app.is_platform_worker', 'true', false)`);
      await appClient.query(`SELECT set_config('app.is_super_admin', 'true', false)`);

      const workerRoutines: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: `SELECT * FROM public.fn_platform_claim_outbox_events('guc-rogue', 5, 30)`,
          params: [],
        },
        {
          sql: `SELECT public.fn_platform_mark_outbox_published($1, 'guc-rogue')`,
          params: [fakeId],
        },
        {
          sql: `SELECT public.fn_platform_mark_outbox_failed($1, 'guc-rogue', 'ERR', 'msg', 10)`,
          params: [fakeId],
        },
        {
          sql: `SELECT public.fn_platform_replay_outbox_event($1)`,
          params: [fakeId],
        },
        {
          sql: `SELECT * FROM public.fn_platform_begin_event_consumption($1, $2, 'platform.system.ping.v1', 'c', 'corr', 'w', 30)`,
          params: [tenantAId, fakeId],
        },
        {
          sql: `SELECT public.fn_platform_complete_event_consumption($1, 'c', 'w', $2)`,
          params: [fakeId, fakeId],
        },
        {
          sql: `SELECT public.fn_platform_fail_event_consumption($1, 'c', 'w', $2, 'ERR', 'msg')`,
          params: [fakeId, fakeId],
        },
      ];

      for (const call of workerRoutines) {
        await expect(appClient.query(call.sql, call.params)).rejects.toThrow(
          /permission denied for function/i,
        );
      }

      // 4. ft360_app cannot assume ft360_worker
      await expect(appClient.query(`SET ROLE ft360_worker`)).rejects.toThrow(
        /permission denied to set role/i,
      );
    } finally {
      await appClient.query(`RESET app.is_platform_worker; RESET app.is_super_admin;`).catch(() => {});
      appClient.release();
    }

    // 5. ft360_worker cannot perform DDL, migrate, assume ft360_migrator, or read business tables directly
    const workerClient = await workerPool.connectClient();
    try {
      await expect(
        workerClient.query(`CREATE TABLE public.rogue_worker_tbl (id int)`),
      ).rejects.toThrow(/permission denied/i);
      await expect(workerClient.query(`SET ROLE ft360_migrator`)).rejects.toThrow(
        /permission denied to set role/i,
      );
      await expect(workerClient.query(`SELECT id FROM public.users LIMIT 1`)).rejects.toThrow(
        /permission denied/i,
      );
      await expect(workerClient.query(`SELECT id FROM public.tenants LIMIT 1`)).rejects.toThrow(
        /permission denied/i,
      );
      await expect(
        workerClient.query(`DELETE FROM public.platform_event_outbox`),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      workerClient.release();
    }

    // 6. ft360_migrator retains only its intended non-superuser/non-bypassrls migration posture
    const migRoleRes = await migratorPool.query<{
      current_user: string;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user::text, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(migRoleRes.rows[0]).toEqual({
      current_user: 'ft360_migrator',
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
    });
  });
});
