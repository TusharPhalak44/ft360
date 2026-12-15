import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { DOMAIN_EVENT_TYPES, type VerifiedTenantContext } from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { PlatformDomainEventPublisher } from '../events/domain-event-publisher.service';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';

export interface UsageMeterSummary {
  readonly meterKey: string;
  readonly usedAmount: number;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly periodStart: string;
  readonly periodEnd: string;
}

export interface SeatSummary {
  readonly tenantId: string;
  readonly usedSeats: number;
  readonly seatLimit: number | null;
  readonly remainingSeats: number | null;
}

@Injectable()
export class UsageMeteringService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly evaluator: EntitlementEvaluationService,
    @Inject(PlatformDomainEventPublisher)
    private readonly eventPublisher: PlatformDomainEventPublisher,
  ) {}

  async recordUsage(
    ctx: VerifiedTenantContext,
    input: {
      moduleKey: string;
      meterKey: string;
      idempotencyKey: string;
      delta: number;
      allowOverage?: boolean;
    },
  ): Promise<{ recorded: boolean; usedAmount: number; limit: number | null }> {
    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const modRes = await tx.query<{ id: string }>(
        `SELECT id FROM public.module_catalog WHERE module_key = $1 AND lifecycle_status = 'ACTIVE'`,
        [input.moduleKey.trim().toLowerCase()],
      );
      const moduleId = modRes.rows[0]?.id;
      if (!moduleId) {
        throw new ForbiddenException({
          code: 'INVALID_OR_INACTIVE_MODULE',
          message: `Module '${input.moduleKey}' is not active.`,
        });
      }

      const now = new Date();
      const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

      const insRes = await tx.query<{ id: string }>(
        `INSERT INTO public.usage_records (tenant_id, meter_key, idempotency_key, delta, actor_user_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, meter_key, idempotency_key) DO NOTHING
         RETURNING id`,
        [ctx.tenantId, input.meterKey, input.idempotencyKey, input.delta, ctx.actorUserId],
      );

      if (insRes.rows.length === 0) {
        const cur = await tx.query<{ used_amount: string }>(
          `SELECT used_amount::text FROM public.usage_meters WHERE tenant_id = $1 AND meter_key = $2 AND period_start = $3`,
          [ctx.tenantId, input.meterKey, periodStart.toISOString()],
        );
        const snap = await this.evaluator.getEffectiveEntitlements(tx, ctx.tenantId);
        return {
          recorded: false,
          usedAmount: Number(cur.rows[0]?.used_amount ?? '0'),
          limit: snap.quotas[input.meterKey]?.limit ?? null,
        };
      }

      const meterRes = await tx.query<{ used_amount: string }>(
        `INSERT INTO public.usage_meters (tenant_id, module_id, meter_key, period_start, period_end, used_amount)
         VALUES ($1, $2, $3, $4, $5, GREATEST(0, $6))
         ON CONFLICT (tenant_id, meter_key, period_start) DO UPDATE
           SET used_amount = GREATEST(0, public.usage_meters.used_amount + EXCLUDED.used_amount),
               updated_at = NOW()
         RETURNING used_amount::text`,
        [ctx.tenantId, moduleId, input.meterKey, periodStart.toISOString(), periodEnd.toISOString(), input.delta],
      );

      const usedAmount = Number(meterRes.rows[0].used_amount);
      const snap = await this.evaluator.getEffectiveEntitlements(tx, ctx.tenantId);
      const limit = snap.quotas[input.meterKey]?.limit ?? null;

      if (limit !== null && usedAmount > limit && !input.allowOverage) {
        throw new ForbiddenException({
          code: 'USAGE_LIMIT_EXCEEDED',
          message: `Usage limit (${limit}) exceeded for meter '${input.meterKey}'.`,
        });
      }

      if (limit !== null && usedAmount >= Math.ceil(limit * 0.8)) {
        const env = this.eventPublisher.buildEnvelope({
          eventType: DOMAIN_EVENT_TYPES.PLATFORM_USAGE_THRESHOLD_CROSSED_V1,
          tenantId: ctx.tenantId,
          aggregateType: 'usage_meter',
          aggregateId: ctx.tenantId,
          producerModule: 'platform-entitlements',
          correlationId: ctx.correlationId,
          payload: { meterKey: input.meterKey, usedAmount, limit },
        });
        await this.eventPublisher.publishInTransaction(tx, env);
      }

      return { recorded: true, usedAmount, limit };
    });
  }

  async getUsageSummary(ctx: VerifiedTenantContext): Promise<UsageMeterSummary[]> {
    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const [rowsRes, snap] = await Promise.all([
        tx.query<{ meter_key: string; used_amount: string; period_start: Date; period_end: Date }>(
          `SELECT meter_key, used_amount::text, period_start, period_end
             FROM public.usage_meters
            WHERE tenant_id = $1
            ORDER BY period_start DESC, meter_key ASC`,
          [ctx.tenantId],
        ),
        this.evaluator.getEffectiveEntitlements(tx, ctx.tenantId),
      ]);
      return rowsRes.rows.map((r) => {
        const used = Number(r.used_amount);
        const limit = snap.quotas[r.meter_key]?.limit ?? null;
        return {
          meterKey: r.meter_key,
          usedAmount: used,
          limit,
          remaining: limit === null ? null : Math.max(0, limit - used),
          periodStart: r.period_start.toISOString(),
          periodEnd: r.period_end.toISOString(),
        };
      });
    });
  }

  async getSeatSummaryInTx(tx: QueryExecutor, tenantId: string): Promise<SeatSummary> {
    const [countRes, snap] = await Promise.all([
      tx.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
           FROM public.tenant_memberships
          WHERE tenant_id = $1
            AND status IN ('ACTIVE', 'SUSPENDED')`,
        [tenantId],
      ),
      this.evaluator.getEffectiveEntitlements(tx, tenantId),
    ]);
    const usedSeats = countRes.rows[0]?.cnt ?? 0;
    const quotaSeatLimit = snap.quotas['workspace.seats']?.limit ?? null;
    const moduleSeatLimits = Object.values(snap.modules ?? {})
      .map((m) => m.seatLimit)
      .filter((v): v is number => typeof v === 'number');
    const seatLimit =
      quotaSeatLimit ?? (moduleSeatLimits.length > 0 ? Math.min(...moduleSeatLimits) : null);
    return {
      tenantId,
      usedSeats,
      seatLimit,
      remainingSeats: seatLimit === null ? null : Math.max(0, seatLimit - usedSeats),
    };
  }

  async getSeatSummary(ctx: VerifiedTenantContext): Promise<SeatSummary> {
    return this.txManager.withVerifiedMemberTransaction(ctx, (tx) =>
      this.getSeatSummaryInTx(tx, ctx.tenantId),
    );
  }

  async assertSeatAvailableInTx(
    tx: QueryExecutor,
    tenantId: string,
    additionalSeats = 1,
  ): Promise<void> {
    const summary = await this.getSeatSummaryInTx(tx, tenantId);
    if (summary.seatLimit !== null && summary.usedSeats + additionalSeats > summary.seatLimit) {
      throw new ForbiddenException({
        code: 'SEAT_LIMIT_EXCEEDED',
        message: `Workspace seat limit (${summary.seatLimit}) reached (${summary.usedSeats} used).`,
      });
    }
  }
}
