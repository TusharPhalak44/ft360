import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { VerifiedTenantContext } from '@ft360/shared-types';
import type { QueryExecutor } from '../../src/database/database.types';
import type { TenantTransactionManager } from '../../src/database/tenant-transaction.manager';
import {
  type EntitlementEvaluationService,
  EntitlementOverrideService,
  UsageMeteringService,
} from '../../src/platform/entitlements';
import type { PlatformDomainEventPublisher } from '../../src/platform/events/domain-event-publisher.service';
import { ScheduledSubscriptionLifecycleService } from '../../src/platform/events/scheduled-subscription-lifecycle.service';
import type { WorkerTransactionHelper } from '../../src/platform/events/worker-transaction.helper';

const TENANT_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d100';
const USER_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d200';
const MEMBERSHIP_A = '0195f3a2-7c40-7b12-9a10-4e8d21b9d300';
const CORR_ID = '0195f3a2-7c40-7b12-9a10-4e8d21b9d400';

const ctxA: VerifiedTenantContext = {
  tenantId: TENANT_A,
  actorUserId: USER_A,
  membershipId: MEMBERSHIP_A,
  correlationId: CORR_ID,
};

describe('Platform P3-02CD — Worker Lifecycle, Overrides, Usage & Seat Enforcement (Unit)', () => {
  it('ScheduledSubscriptionLifecycleService bounds batch size and executes worker sweep', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [{ transitioned_count: 3 }] });
    const workerTx = {
      withWorkerTransaction: jest.fn(async (fn) => fn({ query })),
    } as unknown as WorkerTransactionHelper;

    const svc = new ScheduledSubscriptionLifecycleService(workerTx);
    const res = await svc.sweepExpiredSubscriptions(9999);
    expect(res.transitionedCount).toBe(3);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('fn_worker_sweep_expired_subscriptions'),
      [500],
    );
  });

  it('EntitlementOverrideService creates/revokes overrides, invalidates cache, and throws NotFoundException when missing', async () => {
    const tx = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'ov-1',
              tenant_id: TENANT_A,
              override_kind: 'ENABLE_MODULE',
              target_key: 'crm',
              override_value: { seatLimit: 10 },
              reason: 'Pilot',
              granted_by_user_id: USER_A,
              expires_at: null,
              revoked_at: null,
              created_at: new Date(),
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }),
    } as unknown as QueryExecutor;

    const txManager = {
      withPlatformAdminTransaction: jest.fn(async (_actor, fn) => fn(tx)),
    } as unknown as TenantTransactionManager;
    const evaluator = {
      executeEntitlementMutation: jest.fn(async (_tx, _tid, fn) => ({
        result: await fn(tx),
        snapshot: { entitlementVersion: 7 },
      })),
      invalidateCache: jest.fn().mockResolvedValue(true),
    } as unknown as EntitlementEvaluationService;
    const eventPublisher = {
      buildEnvelope: jest.fn((x) => x),
      publishInTransaction: jest.fn().mockResolvedValue(undefined),
    } as unknown as PlatformDomainEventPublisher;

    const svc = new EntitlementOverrideService(txManager, evaluator, eventPublisher);
    const created = await svc.createOverride(ctxA, {
      overrideKind: 'ENABLE_MODULE',
      targetKey: 'CRM',
      overrideValue: { seatLimit: 10 },
      reason: 'Pilot',
    });
    expect(created.override.targetKey).toBe('crm');
    expect(created.entitlementVersion).toBe(7);
    expect(evaluator.invalidateCache).toHaveBeenCalledWith(TENANT_A);

    await expect(svc.revokeOverride(ctxA, 'ov-missing')).rejects.toThrow(NotFoundException);
  });

  it('UsageMeteringService enforces idempotency, usage limits, 80% threshold events, and seat caps', async () => {
    const tx = {
      query: jest
        .fn()
        // 1. module_catalog lookup
        .mockResolvedValueOnce({ rows: [{ id: 'mod-crm' }] })
        // 2. usage_records insert (idempotent hit -> 0 rows)
        .mockResolvedValueOnce({ rows: [] })
        // 3. usage_meters current
        .mockResolvedValueOnce({ rows: [{ used_amount: '40' }] })
        // 4. second call: module_catalog
        .mockResolvedValueOnce({ rows: [{ id: 'mod-crm' }] })
        // 5. usage_records insert (new -> 1 row)
        .mockResolvedValueOnce({ rows: [{ id: 'ur-1' }] })
        // 6. usage_meters upsert -> 85 (80% of 100)
        .mockResolvedValueOnce({ rows: [{ used_amount: '85' }] })
        // 7. third call: module_catalog
        .mockResolvedValueOnce({ rows: [{ id: 'mod-crm' }] })
        // 8. usage_records insert
        .mockResolvedValueOnce({ rows: [{ id: 'ur-2' }] })
        // 9. usage_meters upsert -> 105 (> 100)
        .mockResolvedValueOnce({ rows: [{ used_amount: '105' }] })
        // 10. assertSeatAvailableInTx -> 5 used
        .mockResolvedValueOnce({ rows: [{ cnt: 5 }] }),
    } as unknown as QueryExecutor;

    const txManager = {
      withVerifiedMemberTransaction: jest.fn(async (_ctx, fn) => fn(tx, MEMBERSHIP_A)),
    } as unknown as TenantTransactionManager;
    const evaluator = {
      getEffectiveEntitlements: jest.fn().mockResolvedValue({
        quotas: {
          'crm.emails': { limit: 100, period: 'MONTHLY', source: 'PLAN' },
          'workspace.seats': { limit: 5, period: 'LIFETIME', source: 'PLAN' },
        },
      }),
    } as unknown as EntitlementEvaluationService;
    const eventPublisher = {
      buildEnvelope: jest.fn((x) => x),
      publishInTransaction: jest.fn().mockResolvedValue(undefined),
    } as unknown as PlatformDomainEventPublisher;

    const svc = new UsageMeteringService(txManager, evaluator, eventPublisher);

    // Duplicate idempotencyKey
    const dup = await svc.recordUsage(ctxA, {
      moduleKey: 'crm',
      meterKey: 'crm.emails',
      idempotencyKey: 'dup-1',
      delta: 10,
    });
    expect(dup.recorded).toBe(false);
    expect(dup.usedAmount).toBe(40);

    // Threshold crossed (85/100)
    const ok = await svc.recordUsage(ctxA, {
      moduleKey: 'crm',
      meterKey: 'crm.emails',
      idempotencyKey: 'new-1',
      delta: 45,
    });
    expect(ok.recorded).toBe(true);
    expect(eventPublisher.publishInTransaction).toHaveBeenCalledTimes(1);

    // Exceeds limit (105/100)
    await expect(
      svc.recordUsage(ctxA, {
        moduleKey: 'crm',
        meterKey: 'crm.emails',
        idempotencyKey: 'over-1',
        delta: 20,
      }),
    ).rejects.toThrow(ForbiddenException);

    // Seat limit reached (5/5)
    await expect(svc.assertSeatAvailableInTx(tx, TENANT_A, 1)).rejects.toThrow(ForbiddenException);
  });
});
