import { ConflictException, Injectable } from '@nestjs/common';
import type {
  AddonKind,
  EffectiveEntitlementsSnapshot,
  OverrideKind,
  SubscriptionStatus,
} from '@ft360/shared-types';
import type { QueryExecutor } from '../../database/database.types';

export interface SubscriptionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly planId: string;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: string;
  readonly currentPeriodEnd: string;
  readonly trialEndsAt: string | null;
  readonly graceEndsAt: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly cancelledAt: string | null;
  readonly pendingPlanId: string | null;
  readonly version: number;
}

export interface SubscriptionItemRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly subscriptionId: string;
  readonly moduleId: string;
  readonly moduleKey: string;
  readonly status: SubscriptionStatus;
  readonly seatLimit: number | null;
  readonly cancelAtPeriodEnd: boolean;
}

export interface SubscriptionAddonRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly subscriptionId: string;
  readonly addonId: string;
  readonly addonCode: string;
  readonly addonKind: AddonKind;
  readonly featureKey: string | null;
  readonly meterKey: string | null;
  readonly grantQuantity: number | null;
  readonly quantity: number;
  readonly status: 'ACTIVE' | 'CANCELLED' | 'EXPIRED';
}

export interface EntitlementOverrideRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly overrideKind: OverrideKind;
  readonly targetKey: string;
  readonly overrideValue: Record<string, unknown>;
  readonly expiresAt: string | null;
}

export interface BillingEventReceipt {
  readonly id: string;
  readonly provider: string;
  readonly externalEventId: string;
  readonly status: string;
  readonly inserted: boolean;
}

export interface SubscriptionHistoryRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly subscriptionId: string;
  readonly eventType: string;
  readonly previousState: Record<string, unknown> | null;
  readonly newState: Record<string, unknown>;
  readonly actorUserId: string | null;
  readonly correlationId: string;
  readonly createdAt: string;
}

export interface StoredEntitlementVersionRecord {
  readonly entitlementVersion: number;
  readonly subscriptionStatus: SubscriptionStatus | 'NONE';
  readonly liveSubscriptionStatus: SubscriptionStatus | null;
  readonly trialEndsAt: string | null;
  readonly graceEndsAt: string | null;
}

@Injectable()
export class SubscriptionRepository {
  async getActiveSubscription(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<SubscriptionRecord | null> {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      plan_id: string;
      status: SubscriptionStatus;
      current_period_start: Date;
      current_period_end: Date;
      trial_ends_at: Date | null;
      grace_ends_at: Date | null;
      cancel_at_period_end: boolean;
      cancelled_at: Date | null;
      pending_plan_id: string | null;
      version: number;
    }>(
      `SELECT id, tenant_id, plan_id, status, current_period_start, current_period_end,
              trial_ends_at, grace_ends_at, cancel_at_period_end, cancelled_at,
              pending_plan_id, version
         FROM public.subscriptions
        WHERE tenant_id = $1
          AND status IN ('TRIALING', 'ACTIVE', 'PAST_DUE')
        ORDER BY created_at DESC
        LIMIT 1`,
      [tenantId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      tenantId: r.tenant_id,
      planId: r.plan_id,
      status: r.status,
      currentPeriodStart: r.current_period_start.toISOString(),
      currentPeriodEnd: r.current_period_end.toISOString(),
      trialEndsAt: r.trial_ends_at ? r.trial_ends_at.toISOString() : null,
      graceEndsAt: r.grace_ends_at ? r.grace_ends_at.toISOString() : null,
      cancelAtPeriodEnd: r.cancel_at_period_end,
      cancelledAt: r.cancelled_at ? r.cancelled_at.toISOString() : null,
      pendingPlanId: r.pending_plan_id,
      version: r.version,
    };
  }

  async listSubscriptionItems(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
  ): Promise<SubscriptionItemRecord[]> {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      subscription_id: string;
      module_id: string;
      module_key: string;
      status: SubscriptionStatus;
      seat_limit: number | null;
      cancel_at_period_end: boolean;
    }>(
      `SELECT si.id, si.tenant_id, si.subscription_id, si.module_id, mc.module_key,
              si.status, si.seat_limit, si.cancel_at_period_end
         FROM public.subscription_items si
         JOIN public.module_catalog mc ON mc.id = si.module_id
        WHERE si.tenant_id = $1
          AND si.subscription_id = $2
        ORDER BY mc.sort_order ASC`,
      [tenantId, subscriptionId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      subscriptionId: r.subscription_id,
      moduleId: r.module_id,
      moduleKey: r.module_key,
      status: r.status,
      seatLimit: r.seat_limit,
      cancelAtPeriodEnd: r.cancel_at_period_end,
    }));
  }

  async listActiveSubscriptionAddons(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
  ): Promise<SubscriptionAddonRecord[]> {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      subscription_id: string;
      addon_id: string;
      addon_code: string;
      addon_kind: AddonKind;
      feature_key: string | null;
      meter_key: string | null;
      grant_quantity: string | number | null;
      quantity: number;
      status: 'ACTIVE' | 'CANCELLED' | 'EXPIRED';
    }>(
      `SELECT sa.id, sa.tenant_id, sa.subscription_id, sa.addon_id, a.addon_code,
              a.addon_kind, fc.feature_key, a.meter_key, a.grant_quantity,
              sa.quantity, sa.status
         FROM public.subscription_addons sa
         JOIN public.addons a ON a.id = sa.addon_id
         LEFT JOIN public.feature_catalog fc ON fc.id = a.feature_id
        WHERE sa.tenant_id = $1
          AND sa.subscription_id = $2
          AND sa.status = 'ACTIVE'`,
      [tenantId, subscriptionId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      subscriptionId: r.subscription_id,
      addonId: r.addon_id,
      addonCode: r.addon_code,
      addonKind: r.addon_kind,
      featureKey: r.feature_key,
      meterKey: r.meter_key,
      grantQuantity: r.grant_quantity === null ? null : Number(r.grant_quantity),
      quantity: r.quantity,
      status: r.status,
    }));
  }

  async createSubscriptionWithItems(
    tx: QueryExecutor,
    params: {
      tenantId: string;
      planId: string;
      status: SubscriptionStatus;
      currentPeriodEnd: Date;
      trialEndsAt?: Date | null;
      items: ReadonlyArray<{ moduleId: string; seatLimit?: number | null }>;
      actorUserId?: string | null;
      correlationId: string;
    },
  ): Promise<SubscriptionRecord> {
    const subRes = await tx.query<{ id: string; version: number; current_period_start: Date; current_period_end: Date }>(
      `INSERT INTO public.subscriptions (
         tenant_id, plan_id, status, current_period_end, trial_ends_at
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING id, version, current_period_start, current_period_end`,
      [
        params.tenantId,
        params.planId,
        params.status,
        params.currentPeriodEnd.toISOString(),
        params.trialEndsAt ? params.trialEndsAt.toISOString() : null,
      ],
    );
    const sub = subRes.rows[0];

    for (const item of params.items) {
      await tx.query(
        `INSERT INTO public.subscription_items (
           tenant_id, subscription_id, module_id, status, seat_limit
         ) VALUES ($1, $2, $3, $4, $5)`,
        [params.tenantId, sub.id, item.moduleId, params.status, item.seatLimit ?? null],
      );
    }

    await tx.query(
      `INSERT INTO public.subscription_history (
         tenant_id, subscription_id, event_type, previous_state, new_state, actor_user_id, correlation_id
       ) VALUES ($1, $2, 'SUBSCRIPTION_CREATED', NULL, $3::jsonb, $4, $5)`,
      [
        params.tenantId,
        sub.id,
        JSON.stringify({ planId: params.planId, status: params.status }),
        params.actorUserId ?? null,
        params.correlationId,
      ],
    );

    return {
      id: sub.id,
      tenantId: params.tenantId,
      planId: params.planId,
      status: params.status,
      currentPeriodStart: sub.current_period_start.toISOString(),
      currentPeriodEnd: sub.current_period_end.toISOString(),
      trialEndsAt: params.trialEndsAt ? params.trialEndsAt.toISOString() : null,
      graceEndsAt: null,
      cancelAtPeriodEnd: false,
      cancelledAt: null,
      pendingPlanId: null,
      version: sub.version,
    };
  }

  async updateSubscriptionOptimistic(
    tx: QueryExecutor,
    params: {
      tenantId: string;
      subscriptionId: string;
      expectedVersion: number;
      status?: SubscriptionStatus;
      planId?: string;
      pendingPlanId?: string | null;
      cancelAtPeriodEnd?: boolean;
      actorUserId?: string | null;
      correlationId: string;
      eventType: string;
    },
  ): Promise<{ version: number; status: SubscriptionStatus; planId: string }> {
    const res = await tx.query<{ version: number; status: SubscriptionStatus; plan_id: string }>(
      `UPDATE public.subscriptions
          SET status = COALESCE($4, status),
              plan_id = COALESCE($5, plan_id),
              pending_plan_id = CASE WHEN $6::boolean THEN $7::uuid ELSE pending_plan_id END,
              cancel_at_period_end = COALESCE($8, cancel_at_period_end),
              version = version + 1,
              updated_at = NOW()
        WHERE tenant_id = $1
          AND id = $2
          AND version = $3
        RETURNING version, status, plan_id`,
      [
        params.tenantId,
        params.subscriptionId,
        params.expectedVersion,
        params.status ?? null,
        params.planId ?? null,
        params.pendingPlanId !== undefined,
        params.pendingPlanId ?? null,
        params.cancelAtPeriodEnd ?? null,
      ],
    );

    const updated = res.rows[0];
    if (!updated) {
      throw new ConflictException({
        code: 'SUBSCRIPTION_VERSION_CONFLICT',
        message: 'Subscription was modified concurrently; refresh and retry.',
      });
    }

    await tx.query(
      `INSERT INTO public.subscription_history (
         tenant_id, subscription_id, event_type, previous_state, new_state, actor_user_id, correlation_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
      [
        params.tenantId,
        params.subscriptionId,
        params.eventType,
        JSON.stringify({ expectedVersion: params.expectedVersion }),
        JSON.stringify({ version: updated.version, status: updated.status, planId: updated.plan_id }),
        params.actorUserId ?? null,
        params.correlationId,
      ],
    );

    return {
      version: updated.version,
      status: updated.status,
      planId: updated.plan_id,
    };
  }

  async cancelSubscriptionItem(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    moduleId: string,
    immediate: boolean,
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `UPDATE public.subscription_items
          SET status = CASE WHEN $4 THEN 'CANCELLED' ELSE status END,
              cancel_at_period_end = TRUE,
              cancelled_at = NOW(),
              updated_at = NOW()
        WHERE tenant_id = $1
          AND subscription_id = $2
          AND module_id = $3
          AND status IN ('TRIALING', 'ACTIVE', 'PAST_DUE')
        RETURNING id`,
      [tenantId, subscriptionId, moduleId, immediate],
    );
    return res.rows.length > 0;
  }

  async listActiveOverrides(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<EntitlementOverrideRecord[]> {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      override_kind: OverrideKind;
      target_key: string;
      override_value: Record<string, unknown>;
      expires_at: Date | null;
    }>(
      `SELECT id, tenant_id, override_kind, target_key, override_value, expires_at
         FROM public.entitlement_overrides
        WHERE tenant_id = $1
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
        ORDER BY created_at ASC`,
      [tenantId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      overrideKind: r.override_kind,
      targetKey: r.target_key,
      overrideValue: r.override_value ?? {},
      expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
    }));
  }

  async getStoredEntitlementVersion(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<StoredEntitlementVersionRecord | null> {
    const res = await tx.query<{
      entitlement_version: string | number;
      subscription_status: SubscriptionStatus | 'NONE';
      live_sub_status: SubscriptionStatus | null;
      trial_ends_at: Date | null;
      grace_ends_at: Date | null;
    }>(
      `SELECT oe.entitlement_version, oe.subscription_status,
              s.status AS live_sub_status, s.trial_ends_at, s.grace_ends_at
         FROM public.organization_entitlements oe
         LEFT JOIN LATERAL (
           SELECT status, trial_ends_at, grace_ends_at
             FROM public.subscriptions
            WHERE tenant_id = oe.tenant_id
              AND status IN ('TRIALING', 'ACTIVE', 'PAST_DUE')
            ORDER BY created_at DESC
            LIMIT 1
         ) s ON TRUE
        WHERE oe.tenant_id = $1`,
      [tenantId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      entitlementVersion: Number(r.entitlement_version),
      subscriptionStatus: r.subscription_status,
      liveSubscriptionStatus: r.live_sub_status,
      trialEndsAt: r.trial_ends_at ? r.trial_ends_at.toISOString() : null,
      graceEndsAt: r.grace_ends_at ? r.grace_ends_at.toISOString() : null,
    };
  }

  async getStoredEntitlementSnapshot(
    tx: QueryExecutor,
    tenantId: string,
  ): Promise<EffectiveEntitlementsSnapshot | null> {
    const res = await tx.query<{
      tenant_id: string;
      entitlement_version: string | number;
      subscription_status: SubscriptionStatus | 'NONE';
      modules: EffectiveEntitlementsSnapshot['modules'];
      features: EffectiveEntitlementsSnapshot['features'];
      quotas: EffectiveEntitlementsSnapshot['quotas'];
      computed_at: Date;
    }>(
      `SELECT tenant_id, entitlement_version, subscription_status, modules, features, quotas, computed_at
         FROM public.organization_entitlements
        WHERE tenant_id = $1`,
      [tenantId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      tenantId: r.tenant_id,
      entitlementVersion: Number(r.entitlement_version),
      subscriptionStatus: r.subscription_status,
      modules: r.modules ?? {},
      features: r.features ?? {},
      quotas: r.quotas ?? {},
      computedAt: r.computed_at.toISOString(),
    };
  }

  async upsertEntitlementSnapshot(
    tx: QueryExecutor,
    snapshot: Omit<EffectiveEntitlementsSnapshot, 'entitlementVersion' | 'computedAt'>,
  ): Promise<EffectiveEntitlementsSnapshot> {
    const res = await tx.query<{ entitlement_version: string | number; computed_at: Date }>(
      `INSERT INTO public.organization_entitlements (
         tenant_id, entitlement_version, subscription_status, modules, features, quotas, computed_at
       ) VALUES ($1, 1, $2, $3::jsonb, $4::jsonb, $5::jsonb, NOW())
       ON CONFLICT (tenant_id) DO UPDATE
         SET entitlement_version = public.organization_entitlements.entitlement_version + 1,
             subscription_status = EXCLUDED.subscription_status,
             modules = EXCLUDED.modules,
             features = EXCLUDED.features,
             quotas = EXCLUDED.quotas,
             computed_at = NOW(),
             updated_at = NOW()
       RETURNING entitlement_version, computed_at`,
      [
        snapshot.tenantId,
        snapshot.subscriptionStatus,
        JSON.stringify(snapshot.modules),
        JSON.stringify(snapshot.features),
        JSON.stringify(snapshot.quotas),
      ],
    );
    return {
      tenantId: snapshot.tenantId,
      entitlementVersion: Number(res.rows[0].entitlement_version),
      subscriptionStatus: snapshot.subscriptionStatus,
      modules: snapshot.modules,
      features: snapshot.features,
      quotas: snapshot.quotas,
      computedAt: res.rows[0].computed_at.toISOString(),
    };
  }

  async recordBillingEventIdempotent(
    tx: QueryExecutor,
    params: {
      provider: string;
      externalEventId: string;
      tenantId?: string | null;
      eventType: string;
      payloadHash: string;
      payload: Record<string, unknown>;
    },
  ): Promise<BillingEventReceipt> {
    const ins = await tx.query<{ id: string; status: string }>(
      `INSERT INTO public.billing_events (
         provider, external_event_id, tenant_id, event_type, payload_hash, payload
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT ON CONSTRAINT uq_billing_events_provider_external DO NOTHING
       RETURNING id, status`,
      [
        params.provider,
        params.externalEventId,
        params.tenantId ?? null,
        params.eventType,
        params.payloadHash,
        JSON.stringify(params.payload),
      ],
    );
    if (ins.rows[0]) {
      return {
        id: ins.rows[0].id,
        provider: params.provider,
        externalEventId: params.externalEventId,
        status: ins.rows[0].status,
        inserted: true,
      };
    }

    const existing = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.billing_events WHERE provider = $1 AND external_event_id = $2`,
      [params.provider, params.externalEventId],
    );
    return {
      id: existing.rows[0].id,
      provider: params.provider,
      externalEventId: params.externalEventId,
      status: existing.rows[0].status,
      inserted: false,
    };
  }

  async listSubscriptionsPaginated(
    tx: QueryExecutor,
    tenantId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: SubscriptionRecord[]; total: number }> {
    const [countRes, rowsRes] = await Promise.all([
      tx.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM public.subscriptions WHERE tenant_id = $1`,
        [tenantId],
      ),
      tx.query<{
        id: string;
        tenant_id: string;
        plan_id: string;
        status: SubscriptionStatus;
        current_period_start: Date;
        current_period_end: Date;
        trial_ends_at: Date | null;
        grace_ends_at: Date | null;
        cancel_at_period_end: boolean;
        cancelled_at: Date | null;
        pending_plan_id: string | null;
        version: number;
      }>(
        `SELECT id, tenant_id, plan_id, status, current_period_start, current_period_end,
                trial_ends_at, grace_ends_at, cancel_at_period_end, cancelled_at,
                pending_plan_id, version
           FROM public.subscriptions
          WHERE tenant_id = $1
          ORDER BY created_at DESC
          LIMIT $2 OFFSET $3`,
        [tenantId, limit, offset],
      ),
    ]);
    return {
      items: rowsRes.rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        planId: r.plan_id,
        status: r.status,
        currentPeriodStart: r.current_period_start.toISOString(),
        currentPeriodEnd: r.current_period_end.toISOString(),
        trialEndsAt: r.trial_ends_at ? r.trial_ends_at.toISOString() : null,
        graceEndsAt: r.grace_ends_at ? r.grace_ends_at.toISOString() : null,
        cancelAtPeriodEnd: r.cancel_at_period_end,
        cancelledAt: r.cancelled_at ? r.cancelled_at.toISOString() : null,
        pendingPlanId: r.pending_plan_id,
        version: r.version,
      })),
      total: Number(countRes.rows[0]?.total ?? '0'),
    };
  }

  async getSubscriptionById(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    lockForUpdate = false,
  ): Promise<SubscriptionRecord | null> {
    const lockClause = lockForUpdate ? ' FOR UPDATE' : '';
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      plan_id: string;
      status: SubscriptionStatus;
      current_period_start: Date;
      current_period_end: Date;
      trial_ends_at: Date | null;
      grace_ends_at: Date | null;
      cancel_at_period_end: boolean;
      cancelled_at: Date | null;
      pending_plan_id: string | null;
      version: number;
    }>(
      `SELECT id, tenant_id, plan_id, status, current_period_start, current_period_end,
              trial_ends_at, grace_ends_at, cancel_at_period_end, cancelled_at,
              pending_plan_id, version
         FROM public.subscriptions
        WHERE tenant_id = $1
          AND id = $2${lockClause}`,
      [tenantId, subscriptionId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      tenantId: r.tenant_id,
      planId: r.plan_id,
      status: r.status,
      currentPeriodStart: r.current_period_start.toISOString(),
      currentPeriodEnd: r.current_period_end.toISOString(),
      trialEndsAt: r.trial_ends_at ? r.trial_ends_at.toISOString() : null,
      graceEndsAt: r.grace_ends_at ? r.grace_ends_at.toISOString() : null,
      cancelAtPeriodEnd: r.cancel_at_period_end,
      cancelledAt: r.cancelled_at ? r.cancelled_at.toISOString() : null,
      pendingPlanId: r.pending_plan_id,
      version: r.version,
    };
  }

  async upsertSubscriptionItem(
    tx: QueryExecutor,
    params: {
      tenantId: string;
      subscriptionId: string;
      moduleId: string;
      status: SubscriptionStatus;
      seatLimit?: number | null;
    },
  ): Promise<string> {
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM public.subscription_items
        WHERE tenant_id = $1 AND subscription_id = $2 AND module_id = $3
        LIMIT 1`,
      [params.tenantId, params.subscriptionId, params.moduleId],
    );
    if (existing.rows[0]) {
      await tx.query(
        `UPDATE public.subscription_items
            SET status = $4,
                seat_limit = COALESCE($5, seat_limit),
                cancel_at_period_end = FALSE,
                cancelled_at = NULL,
                updated_at = NOW()
          WHERE tenant_id = $1 AND id = $2 AND subscription_id = $3`,
        [params.tenantId, existing.rows[0].id, params.subscriptionId, params.status, params.seatLimit ?? null],
      );
      return existing.rows[0].id;
    }

    const ins = await tx.query<{ id: string }>(
      `INSERT INTO public.subscription_items (
         tenant_id, subscription_id, module_id, status, seat_limit
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [params.tenantId, params.subscriptionId, params.moduleId, params.status, params.seatLimit ?? null],
    );
    return ins.rows[0].id;
  }

  async cancelSubscriptionItemById(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    itemId: string,
    immediate: boolean,
  ): Promise<{ cancelled: boolean; moduleId?: string; moduleKey?: string }> {
    const res = await tx.query<{ module_id: string; module_key: string }>(
      `UPDATE public.subscription_items si
          SET status = CASE WHEN $4 THEN 'CANCELLED' ELSE si.status END,
              cancel_at_period_end = TRUE,
              cancelled_at = NOW(),
              updated_at = NOW()
         FROM public.module_catalog mc
        WHERE si.tenant_id = $1
          AND si.subscription_id = $2
          AND si.id = $3
          AND mc.id = si.module_id
          AND si.status IN ('TRIALING', 'ACTIVE', 'PAST_DUE')
        RETURNING si.module_id, mc.module_key`,
      [tenantId, subscriptionId, itemId, immediate],
    );
    const row = res.rows[0];
    return row ? { cancelled: true, moduleId: row.module_id, moduleKey: row.module_key } : { cancelled: false };
  }

  async activateSubscriptionAddon(
    tx: QueryExecutor,
    params: { tenantId: string; subscriptionId: string; addonId: string; quantity: number },
  ): Promise<void> {
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM public.subscription_addons
        WHERE tenant_id = $1 AND subscription_id = $2 AND addon_id = $3 AND status = 'ACTIVE'
        LIMIT 1`,
      [params.tenantId, params.subscriptionId, params.addonId],
    );
    if (existing.rows[0]) {
      await tx.query(
        `UPDATE public.subscription_addons SET quantity = $3, updated_at = NOW() WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, existing.rows[0].id, params.quantity],
      );
      return;
    }
    await tx.query(
      `INSERT INTO public.subscription_addons (tenant_id, subscription_id, addon_id, quantity, status)
       VALUES ($1, $2, $3, $4, 'ACTIVE')`,
      [params.tenantId, params.subscriptionId, params.addonId, params.quantity],
    );
  }

  async cancelSubscriptionAddon(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    addonId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `UPDATE public.subscription_addons
          SET status = 'CANCELLED', cancelled_at = NOW(), updated_at = NOW()
        WHERE tenant_id = $1 AND subscription_id = $2 AND addon_id = $3 AND status = 'ACTIVE'
        RETURNING id`,
      [tenantId, subscriptionId, addonId],
    );
    return res.rows.length > 0;
  }

  async updateItemsStatusForSubscription(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    nextStatus: SubscriptionStatus,
    setCancelledAt = false,
  ): Promise<void> {
    await tx.query(
      `UPDATE public.subscription_items
          SET status = $3,
              cancelled_at = CASE WHEN $4 THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
              updated_at = NOW()
        WHERE tenant_id = $1
          AND subscription_id = $2
          AND status IN ('TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED')`,
      [tenantId, subscriptionId, nextStatus, setCancelledAt],
    );
  }

  async cancelAllActiveAddonsForSubscription(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE public.subscription_addons
          SET status = 'CANCELLED', cancelled_at = NOW(), updated_at = NOW()
        WHERE tenant_id = $1 AND subscription_id = $2 AND status = 'ACTIVE'`,
      [tenantId, subscriptionId],
    );
  }

  async applySubscriptionLifecycleUpdate(
    tx: QueryExecutor,
    params: {
      tenantId: string;
      subscriptionId: string;
      expectedVersion: number;
      status?: SubscriptionStatus;
      planId?: string;
      pendingPlanId?: string | null;
      currentPeriodStart?: Date;
      currentPeriodEnd?: Date;
      trialEndsAt?: Date | null;
      graceEndsAt?: Date | null;
      cancelAtPeriodEnd?: boolean;
      cancelledAt?: Date | null;
      actorUserId?: string | null;
      correlationId: string;
      eventType: string;
      previousState: Record<string, unknown>;
      newState: Record<string, unknown>;
    },
  ): Promise<SubscriptionRecord> {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      plan_id: string;
      status: SubscriptionStatus;
      current_period_start: Date;
      current_period_end: Date;
      trial_ends_at: Date | null;
      grace_ends_at: Date | null;
      cancel_at_period_end: boolean;
      cancelled_at: Date | null;
      pending_plan_id: string | null;
      version: number;
    }>(
      `UPDATE public.subscriptions
          SET status = COALESCE($4, status),
              plan_id = COALESCE($5, plan_id),
              pending_plan_id = CASE WHEN $6::boolean THEN $7::uuid ELSE pending_plan_id END,
              current_period_start = COALESCE($8::timestamptz, current_period_start),
              current_period_end = COALESCE($9::timestamptz, current_period_end),
              trial_ends_at = CASE WHEN $10::boolean THEN $11::timestamptz ELSE trial_ends_at END,
              grace_ends_at = CASE WHEN $12::boolean THEN $13::timestamptz ELSE grace_ends_at END,
              cancel_at_period_end = COALESCE($14, cancel_at_period_end),
              cancelled_at = CASE WHEN $15::boolean THEN $16::timestamptz ELSE cancelled_at END,
              version = version + 1,
              updated_at = NOW()
        WHERE tenant_id = $1
          AND id = $2
          AND version = $3
        RETURNING id, tenant_id, plan_id, status, current_period_start, current_period_end,
                  trial_ends_at, grace_ends_at, cancel_at_period_end, cancelled_at,
                  pending_plan_id, version`,
      [
        params.tenantId,
        params.subscriptionId,
        params.expectedVersion,
        params.status ?? null,
        params.planId ?? null,
        params.pendingPlanId !== undefined,
        params.pendingPlanId ?? null,
        params.currentPeriodStart ? params.currentPeriodStart.toISOString() : null,
        params.currentPeriodEnd ? params.currentPeriodEnd.toISOString() : null,
        params.trialEndsAt !== undefined,
        params.trialEndsAt ? params.trialEndsAt.toISOString() : null,
        params.graceEndsAt !== undefined,
        params.graceEndsAt ? params.graceEndsAt.toISOString() : null,
        params.cancelAtPeriodEnd ?? null,
        params.cancelledAt !== undefined,
        params.cancelledAt ? params.cancelledAt.toISOString() : null,
      ],
    );

    const r = res.rows[0];
    if (!r) {
      throw new ConflictException({
        code: 'SUBSCRIPTION_VERSION_CONFLICT',
        message: 'Subscription was modified concurrently; refresh and retry.',
      });
    }

    await tx.query(
      `INSERT INTO public.subscription_history (
         tenant_id, subscription_id, event_type, previous_state, new_state, actor_user_id, correlation_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
      [
        params.tenantId,
        params.subscriptionId,
        params.eventType,
        JSON.stringify(params.previousState),
        JSON.stringify({ ...params.newState, version: r.version }),
        params.actorUserId ?? null,
        params.correlationId,
      ],
    );

    return {
      id: r.id,
      tenantId: r.tenant_id,
      planId: r.plan_id,
      status: r.status,
      currentPeriodStart: r.current_period_start.toISOString(),
      currentPeriodEnd: r.current_period_end.toISOString(),
      trialEndsAt: r.trial_ends_at ? r.trial_ends_at.toISOString() : null,
      graceEndsAt: r.grace_ends_at ? r.grace_ends_at.toISOString() : null,
      cancelAtPeriodEnd: r.cancel_at_period_end,
      cancelledAt: r.cancelled_at ? r.cancelled_at.toISOString() : null,
      pendingPlanId: r.pending_plan_id,
      version: r.version,
    };
  }

  async recordSubscriptionHistory(
    tx: QueryExecutor,
    params: {
      tenantId: string;
      subscriptionId: string;
      eventType: string;
      previousState: Record<string, unknown> | null;
      newState: Record<string, unknown>;
      actorUserId?: string | null;
      correlationId: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO public.subscription_history (
         tenant_id, subscription_id, event_type, previous_state, new_state, actor_user_id, correlation_id
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
      [
        params.tenantId,
        params.subscriptionId,
        params.eventType,
        params.previousState ? JSON.stringify(params.previousState) : null,
        JSON.stringify(params.newState),
        params.actorUserId ?? null,
        params.correlationId,
      ],
    );
  }

  async findHistoryByIdempotencyKey(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    eventType: string,
    idempotencyKey: string,
  ): Promise<boolean> {
    const res = await tx.query<{ id: string }>(
      `SELECT id FROM public.subscription_history
        WHERE tenant_id = $1
          AND subscription_id = $2
          AND event_type = $3
          AND new_state ->> 'idempotencyKey' = $4
        LIMIT 1`,
      [tenantId, subscriptionId, eventType, idempotencyKey],
    );
    return res.rows.length > 0;
  }

  async listSubscriptionHistory(
    tx: QueryExecutor,
    tenantId: string,
    subscriptionId: string,
    limit = 20,
    offset = 0,
  ): Promise<SubscriptionHistoryRecord[]> {
    const res = await tx.query<{
      id: string;
      tenant_id: string;
      subscription_id: string;
      event_type: string;
      previous_state: Record<string, unknown> | null;
      new_state: Record<string, unknown>;
      actor_user_id: string | null;
      correlation_id: string;
      created_at: Date;
    }>(
      `SELECT id, tenant_id, subscription_id, event_type, previous_state, new_state,
              actor_user_id, correlation_id, created_at
         FROM public.subscription_history
        WHERE tenant_id = $1 AND subscription_id = $2
        ORDER BY created_at DESC
        LIMIT $3 OFFSET $4`,
      [tenantId, subscriptionId, limit, offset],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      subscriptionId: r.subscription_id,
      eventType: r.event_type,
      previousState: r.previous_state,
      newState: r.new_state,
      actorUserId: r.actor_user_id,
      correlationId: r.correlation_id,
      createdAt: r.created_at.toISOString(),
    }));
  }
}
