import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  DOMAIN_EVENT_TYPES,
  type OverrideKind,
  type VerifiedTenantContext,
} from '@ft360/shared-types';
import { UnauthorizedTenantMembershipError } from '../../database/database.types';
import { TenantTransactionManager } from '../../database/tenant-transaction.manager';
import { PlatformDomainEventPublisher } from '../events/domain-event-publisher.service';
import { EntitlementEvaluationService } from './entitlement-evaluator.service';

export interface OverrideSummaryRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly overrideKind: OverrideKind;
  readonly targetKey: string;
  readonly overrideValue: Record<string, unknown>;
  readonly reason: string;
  readonly grantedByUserId: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

@Injectable()
export class EntitlementOverrideService {
  constructor(
    private readonly txManager: TenantTransactionManager,
    private readonly evaluator: EntitlementEvaluationService,
    @Inject(PlatformDomainEventPublisher)
    private readonly eventPublisher: PlatformDomainEventPublisher,
  ) {}

  async listOverrides(
    ctx: VerifiedTenantContext,
    includeRevoked = false,
  ): Promise<OverrideSummaryRecord[]> {
    return this.txManager.withVerifiedMemberTransaction(ctx, async (tx) => {
      const whereRevoked = includeRevoked ? '' : ' AND revoked_at IS NULL';
      const res = await tx.query<{
        id: string;
        tenant_id: string;
        override_kind: OverrideKind;
        target_key: string;
        override_value: Record<string, unknown>;
        reason: string;
        granted_by_user_id: string;
        expires_at: Date | null;
        revoked_at: Date | null;
        created_at: Date;
      }>(
        `SELECT id, tenant_id, override_kind, target_key, override_value, reason,
                granted_by_user_id, expires_at, revoked_at, created_at
           FROM public.entitlement_overrides
          WHERE tenant_id = $1${whereRevoked}
          ORDER BY created_at DESC`,
        [ctx.tenantId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        overrideKind: r.override_kind,
        targetKey: r.target_key,
        overrideValue: r.override_value ?? {},
        reason: r.reason,
        grantedByUserId: r.granted_by_user_id,
        expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
        revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      }));
    });
  }

  async createOverride(
    ctx: VerifiedTenantContext,
    input: {
      overrideKind: OverrideKind;
      targetKey: string;
      overrideValue: Record<string, unknown>;
      reason: string;
      expiresAt?: string | null;
    },
  ): Promise<{ override: OverrideSummaryRecord; entitlementVersion: number }> {
    const out = await this.runPlatformAdmin<{
      override: OverrideSummaryRecord;
      entitlementVersion: number;
    }>(ctx.actorUserId, ctx.tenantId, async (tx) => {
        const { result: created, snapshot } = await this.evaluator.executeEntitlementMutation(
          tx,
          ctx.tenantId,
          async () => {
            const res = await tx.query<{
              id: string;
              tenant_id: string;
              override_kind: OverrideKind;
              target_key: string;
              override_value: Record<string, unknown>;
              reason: string;
              granted_by_user_id: string;
              expires_at: Date | null;
              revoked_at: Date | null;
              created_at: Date;
            }>(
              `INSERT INTO public.entitlement_overrides (
                 tenant_id, override_kind, target_key, override_value, reason,
                 granted_by_user_id, expires_at, correlation_id
               ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::timestamptz, $8)
               RETURNING id, tenant_id, override_kind, target_key, override_value, reason,
                         granted_by_user_id, expires_at, revoked_at, created_at`,
              [
                ctx.tenantId,
                input.overrideKind,
                input.targetKey.trim().toLowerCase(),
                JSON.stringify(input.overrideValue ?? {}),
                input.reason,
                ctx.actorUserId,
                input.expiresAt ?? null,
                ctx.correlationId,
              ],
            );
            const r = res.rows[0];
            return {
              id: r.id,
              tenantId: r.tenant_id,
              overrideKind: r.override_kind,
              targetKey: r.target_key,
              overrideValue: r.override_value ?? {},
              reason: r.reason,
              grantedByUserId: r.granted_by_user_id,
              expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
              revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
              createdAt: r.created_at.toISOString(),
            };
          },
        );

        const env = this.eventPublisher.buildEnvelope({
          eventType: DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_CREATED_V1,
          tenantId: ctx.tenantId,
          aggregateType: 'entitlement_override',
          aggregateId: created.id,
          producerModule: 'platform-entitlements',
          correlationId: ctx.correlationId,
          payload: {
            overrideId: created.id,
            overrideKind: created.overrideKind,
            targetKey: created.targetKey,
            entitlementVersion: snapshot.entitlementVersion,
          },
        });
        await this.eventPublisher.publishInTransaction(tx, env);

        return { override: created, entitlementVersion: snapshot.entitlementVersion };
      },
    );

    await this.evaluator.invalidateCache(ctx.tenantId);
    return out;
  }

  async revokeOverride(
    ctx: VerifiedTenantContext,
    overrideId: string,
  ): Promise<{ revoked: boolean; entitlementVersion: number }> {
    const out = await this.runPlatformAdmin<{
      revoked: boolean;
      entitlementVersion: number;
    }>(ctx.actorUserId, ctx.tenantId, async (tx) => {
        const { snapshot } = await this.evaluator.executeEntitlementMutation(
          tx,
          ctx.tenantId,
          async () => {
            const res = await tx.query<{ id: string }>(
              `UPDATE public.entitlement_overrides
                  SET revoked_at = NOW(), updated_at = NOW()
                WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL
                RETURNING id`,
              [ctx.tenantId, overrideId],
            );
            if (res.rows.length === 0) {
              throw new NotFoundException({
                code: 'ENTITLEMENT_OVERRIDE_NOT_FOUND',
                message: `Active override '${overrideId}' was not found.`,
              });
            }
            return true;
          },
        );

        const env = this.eventPublisher.buildEnvelope({
          eventType: DOMAIN_EVENT_TYPES.PLATFORM_ENTITLEMENT_OVERRIDE_REVOKED_V1,
          tenantId: ctx.tenantId,
          aggregateType: 'entitlement_override',
          aggregateId: overrideId,
          producerModule: 'platform-entitlements',
          correlationId: ctx.correlationId,
          payload: {
            overrideId,
            entitlementVersion: snapshot.entitlementVersion,
          },
        });
        await this.eventPublisher.publishInTransaction(tx, env);

        return { revoked: true, entitlementVersion: snapshot.entitlementVersion };
      },
    );

    await this.evaluator.invalidateCache(ctx.tenantId);
    return out;
  }

  private async runPlatformAdmin<T>(
    actorUserId: string,
    tenantId: string,
    fn: Parameters<TenantTransactionManager['withPlatformAdminTransaction']>[1],
  ): Promise<T> {
    try {
      return await this.txManager.withPlatformAdminTransaction<T>(
        actorUserId,
        fn as never,
        tenantId,
      );
    } catch (err) {
      if (err instanceof UnauthorizedTenantMembershipError) {
        throw new ForbiddenException({
          code: 'NOT_PLATFORM_SUPER_ADMIN',
          message: 'Platform Super Admin privileges are required for entitlement overrides.',
        });
      }
      throw err;
    }
  }
}
