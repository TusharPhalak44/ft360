import { randomUUID } from 'node:crypto';
import {
  DOMAIN_EVENT_TYPES,
  isValidDomainEventName,
  parseEventTypeVersion,
  validateDomainEventEnvelope,
} from '@ft360/shared-types';
import { loadAppConfig, loadWorkerDatabaseConfig } from '../../src/config/env.config';
import { AppModule } from '../../src/app.module';
import type { QueryExecutor } from '../../src/database/database.types';
import { AuthModule } from '../../src/modules/auth/auth.module';
import {
  ConsumerRegistry,
  EventDispatcher,
  InvalidDomainEventContractError,
  OutboxRelayWorkerService,
  PlatformDomainEventPublisher,
  computeExponentialBackoffSeconds,
  type EventConsumer,
  type IdempotencyRepository,
  type OutboxEventRecord,
  type OutboxRepository,
  type WorkerOutboxRepository,
} from '../../src/platform/events';

const TENANT_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d100';
const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d200';

describe('Platform P2 — Domain Event Contracts, Publisher, Dispatcher & Decoupling (Unit)', () => {
  describe('DomainEventEnvelope & EventContractRegistry', () => {
    it('validates canonical <domain>.<aggregate>.<action>.v<version> names and versions', () => {
      expect(isValidDomainEventName('tenant.membership.invited.v1')).toBe(true);
      expect(isValidDomainEventName('platform.system.ping.v12')).toBe(true);
      expect(isValidDomainEventName('invalid_name')).toBe(false);
      expect(isValidDomainEventName('tenant.membership.invited.v0')).toBe(false);
      expect(parseEventTypeVersion('tenant.membership.invited.v3')).toBe(3);
    });

    it('accepts a valid known domain event envelope', () => {
      const result = validateDomainEventEnvelope({
        eventId: randomUUID(),
        eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        eventVersion: 1,
        tenantId: TENANT_ID,
        aggregateType: 'platform_probe',
        aggregateId: 'probe-1',
        occurredAt: new Date().toISOString(),
        producerModule: 'platform-events',
        correlationId: CORR_ID,
        payload: {
          probeId: 'probe-1',
          message: 'hello',
        },
      });

      expect(result.valid).toBe(true);
    });

    it('rejects mismatched version, missing payload fields, and unknown contracts', () => {
      const mismatched = validateDomainEventEnvelope({
        eventId: randomUUID(),
        eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        eventVersion: 2,
        tenantId: TENANT_ID,
        aggregateType: 'platform_probe',
        aggregateId: 'probe-1',
        occurredAt: new Date().toISOString(),
        producerModule: 'platform-events',
        correlationId: CORR_ID,
        payload: { probeId: '', message: '' },
      });
      expect(mismatched.valid).toBe(false);

      const unknown = validateDomainEventEnvelope({
        eventId: randomUUID(),
        eventType: 'custom.domain.unknown.v1',
        eventVersion: 1,
        tenantId: TENANT_ID,
        aggregateType: 'custom',
        aggregateId: '1',
        occurredAt: new Date().toISOString(),
        producerModule: 'custom',
        correlationId: CORR_ID,
        payload: {},
      });
      expect(unknown.valid).toBe(false);
    });
  });

  describe('PlatformDomainEventPublisher', () => {
    it('rejects invalid contracts before calling OutboxRepository', async () => {
      const insertInTransaction = jest.fn();
      const publisher = new PlatformDomainEventPublisher({
        insertInTransaction,
      } as unknown as OutboxRepository);

      const badEnvelope = publisher.buildEnvelope({
        eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        tenantId: 'not-a-uuid',
        aggregateType: 'platform_probe',
        aggregateId: 'p1',
        producerModule: 'platform-events',
        correlationId: CORR_ID,
        payload: { probeId: 'p1', message: 'ok' },
      });

      await expect(
        publisher.publishInTransaction({} as QueryExecutor, badEnvelope),
      ).rejects.toThrow(InvalidDomainEventContractError);
      expect(insertInTransaction).not.toHaveBeenCalled();
    });

    it('delegates valid envelopes to OutboxRepository.insertInTransaction', async () => {
      const fakeRecord = { id: randomUUID() } as OutboxEventRecord;
      const insertInTransaction = jest.fn().mockResolvedValue(fakeRecord);
      const publisher = new PlatformDomainEventPublisher({
        insertInTransaction,
      } as unknown as OutboxRepository);

      const envelope = publisher.buildEnvelope({
        eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        tenantId: TENANT_ID,
        aggregateType: 'platform_probe',
        aggregateId: 'p1',
        producerModule: 'platform-events',
        correlationId: CORR_ID,
        payload: { probeId: 'p1', message: 'ok' },
      });

      const tx = {} as QueryExecutor;
      const saved = await publisher.publishInTransaction(tx, envelope);
      expect(saved).toBe(fakeRecord);
      expect(insertInTransaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('ConsumerRegistry & EventDispatcher', () => {
    function makeRecord(overrides: Partial<OutboxEventRecord> = {}): OutboxEventRecord {
      return {
        id: randomUUID(),
        eventId: randomUUID(),
        eventType: DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1,
        eventVersion: 1,
        tenantId: TENANT_ID,
        organizationId: null,
        aggregateType: 'platform_probe',
        aggregateId: 'probe-1',
        producerModule: 'platform-events',
        correlationId: CORR_ID,
        causationId: null,
        payload: { probeId: 'probe-1', message: 'ping' },
        metadata: {},
        occurredAt: new Date().toISOString(),
        status: 'PROCESSING',
        attemptCount: 1,
        maxAttempts: 5,
        availableAt: new Date().toISOString(),
        leaseOwner: 'worker-1',
        leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
        lastErrorCode: null,
        lastErrorMessage: null,
        publishedAt: null,
        deadLetteredAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...overrides,
      };
    }

    it('rejects duplicate consumer registrations', () => {
      const registry = new ConsumerRegistry();
      const consumer: EventConsumer = {
        consumerName: 'audit-projection',
        subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
        handle: async () => undefined,
      };
      registry.registerConsumer(consumer);
      expect(() => registry.registerConsumer(consumer)).toThrow(
        /Duplicate event consumer registration/,
      );
    });

    it('isolates consumer failures, enforces inbox idempotency, and computes exponential backoff', async () => {
      const registry = new ConsumerRegistry();
      const handleA = jest.fn().mockRejectedValue(new Error('downstream timeout'));
      const handleB = jest.fn().mockResolvedValue(undefined);

      registry.registerConsumer({
        consumerName: 'consumer-a',
        subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
        handle: handleA,
      });
      registry.registerConsumer({
        consumerName: 'consumer-b',
        subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
        handle: handleB,
      });

      const outboxRepo = {
        claimBatch: jest.fn(),
        markPublished: jest.fn().mockResolvedValue(true),
        markFailed: jest.fn().mockResolvedValue('PENDING'),
      } as unknown as WorkerOutboxRepository;

      const idempotencyRepo = {
        beginConsumption: jest
          .fn()
          .mockResolvedValueOnce({ state: 'ACQUIRED', leaseToken: 'tok-a1' })
          .mockResolvedValueOnce({ state: 'ACQUIRED', leaseToken: 'tok-b1' })
          .mockResolvedValueOnce({ state: 'ACQUIRED', leaseToken: 'tok-a2' })
          .mockResolvedValueOnce({ state: 'ALREADY_PROCESSED', leaseToken: null }),
        completeConsumption: jest.fn().mockResolvedValue(true),
        failConsumption: jest.fn().mockResolvedValue(true),
      } as unknown as IdempotencyRepository;

      const dispatcher = new EventDispatcher(outboxRepo, idempotencyRepo, registry);
      const record = makeRecord({ attemptCount: 2 });

      const firstOutcome = await dispatcher.dispatchOutboxRecord(record, 'worker-1');
      expect(firstOutcome.finalOutboxStatus).toBe('PENDING');
      expect(handleA).toHaveBeenCalledTimes(1);
      expect(handleB).toHaveBeenCalledTimes(1);
      expect(idempotencyRepo.failConsumption).toHaveBeenCalledWith(
        record.eventId,
        'consumer-a',
        'worker-1',
        'tok-a1',
        'Error',
        'downstream timeout',
      );
      expect(idempotencyRepo.completeConsumption).toHaveBeenCalledWith(
        record.eventId,
        'consumer-b',
        'worker-1',
        'tok-b1',
      );
      expect(outboxRepo.markFailed).toHaveBeenCalledWith(
        record.id,
        'worker-1',
        'Error',
        'downstream timeout',
        computeExponentialBackoffSeconds(2),
      );

      handleA.mockResolvedValueOnce(undefined);
      const secondOutcome = await dispatcher.dispatchOutboxRecord(
        { ...record, attemptCount: 3 },
        'worker-1',
      );
      expect(secondOutcome.finalOutboxStatus).toBe('PUBLISHED');
      expect(handleA).toHaveBeenCalledTimes(2);
      expect(handleB).toHaveBeenCalledTimes(1);
      expect(secondOutcome.consumerResults).toEqual([
        { consumerName: 'consumer-a', status: 'PROCESSED' },
        { consumerName: 'consumer-b', status: 'SKIPPED_ALREADY_PROCESSED' },
      ]);
    });

    it('skips IN_PROGRESS consumers and refuses PUBLISHED when stale lease is lost', async () => {
      const registry = new ConsumerRegistry();
      const handleInProgress = jest.fn();
      const handleStale = jest.fn().mockResolvedValue(undefined);

      registry.registerConsumer({
        consumerName: 'in-progress-consumer',
        subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
        handle: handleInProgress,
      });
      registry.registerConsumer({
        consumerName: 'stale-consumer',
        subscribedEventTypes: [DOMAIN_EVENT_TYPES.PLATFORM_SYSTEM_PING_V1],
        handle: handleStale,
      });

      const outboxRepo = {
        claimBatch: jest.fn(),
        markPublished: jest.fn().mockResolvedValue(true),
        markFailed: jest.fn().mockResolvedValue('PENDING'),
      } as unknown as WorkerOutboxRepository;

      const idempotencyRepo = {
        beginConsumption: jest
          .fn()
          .mockResolvedValueOnce({ state: 'IN_PROGRESS', leaseToken: null })
          .mockResolvedValueOnce({ state: 'ACQUIRED', leaseToken: 'tok-stale' }),
        completeConsumption: jest.fn().mockResolvedValueOnce(false),
        failConsumption: jest.fn(),
      } as unknown as IdempotencyRepository;

      const dispatcher = new EventDispatcher(outboxRepo, idempotencyRepo, registry);
      const outcome = await dispatcher.dispatchOutboxRecord(makeRecord(), 'worker-stale');

      expect(handleInProgress).not.toHaveBeenCalled();
      expect(handleStale).toHaveBeenCalledTimes(1);
      expect(outboxRepo.markPublished).not.toHaveBeenCalled();
      expect(outboxRepo.markFailed).toHaveBeenCalled();
      expect(outcome.finalOutboxStatus).toBe('PENDING');
      expect(outcome.consumerResults).toEqual([
        { consumerName: 'in-progress-consumer', status: 'SKIPPED_IN_PROGRESS' },
        { consumerName: 'stale-consumer', status: 'STALE_LEASE_LOST' },
      ]);
    });
  });

  describe('AuthModule & Worker Decoupling', () => {
    it('does not mark AuthModule as @Global()', () => {
      const isGlobal = Reflect.getMetadata('__module:global__', AuthModule);
      expect(isGlobal).toBeUndefined();
    });

    it('does not wire OutboxRelayWorkerService into HTTP AppModule', () => {
      const imports = Reflect.getMetadata('imports', AppModule) as unknown[];
      const providers = Reflect.getMetadata('providers', AppModule) as unknown[];
      expect(imports).not.toContain(OutboxRelayWorkerService);
      expect(providers).not.toContain(OutboxRelayWorkerService);
    });

    it('enforces isolated worker DB config and rejects shared API/migrator credentials', () => {
      const baseEnv = {
        NODE_ENV: 'production',
        AUTH_JWT_SECRET: 'a'.repeat(32),
        AUTH_OUTBOX_ENCRYPTION_SECRET: 'b'.repeat(32),
        AUTH_MAIL_PROVIDER: 'smtp',
        AUTH_SMTP_HOST: 'smtp.example.local',
        STORAGE_DRIVER: 's3',
        AWS_S3_BUCKET: 'ft360-prod-bucket',
        AWS_REGION: 'us-east-1',
        DATABASE_APP_URL: 'postgresql://ft360_app:app_pw@db:5432/ft360',
        DATABASE_MIGRATOR_URL: 'postgresql://ft360_migrator:mig_pw@db:5432/ft360',
      };

      expect(() => loadWorkerDatabaseConfig({ ...baseEnv })).toThrow(
        /Missing required environment variable: DATABASE_WORKER_URL/,
      );

      expect(() =>
        loadWorkerDatabaseConfig({
          ...baseEnv,
          DATABASE_WORKER_URL: baseEnv.DATABASE_APP_URL,
        }),
      ).toThrow(/Security violation/);

      expect(() =>
        loadWorkerDatabaseConfig({
          ...baseEnv,
          DATABASE_WORKER_URL: 'postgresql://ft360_app:other_pw@db:5432/ft360',
        }),
      ).toThrow(/Security violation/);

      const workerCfg = loadWorkerDatabaseConfig({
        ...baseEnv,
        DATABASE_WORKER_URL: 'postgresql://ft360_worker:worker_pw@db:5432/ft360',
      });
      expect(workerCfg.expectedRole).toBe('ft360_worker');

      const appCfg = loadAppConfig({
        ...baseEnv,
        DATABASE_WORKER_URL: 'postgresql://ft360_worker:worker_pw@db:5432/ft360',
      });
      expect((appCfg.database as Record<string, unknown>).workerUrl).toBeUndefined();
    });
  });
});
