import { Injectable } from '@nestjs/common';
import type {
  AddonKind,
  BillingInterval,
  FeatureCatalogItem,
  FeatureValueType,
  ModuleCatalogItem,
  ModuleLifecycleStatus,
  PlanDefinition,
  PlanKind,
  SeatScope,
  TrialScope,
} from '@ft360/shared-types';
import { DatabasePoolService } from '../../database/database-pool.service';
import type { QueryExecutor } from '../../database/database.types';

interface ModuleRow {
  id: string;
  module_key: string;
  display_name: string;
  description: string;
  lifecycle_status: ModuleLifecycleStatus;
  is_core: boolean;
  sort_order: number;
}

interface FeatureRow {
  id: string;
  module_id: string;
  feature_key: string;
  display_name: string;
  description: string;
  value_type: FeatureValueType;
  default_limit: string | number | null;
  is_active: boolean;
}

interface PlanRow {
  id: string;
  plan_code: string;
  version: number;
  name: string;
  description: string;
  plan_kind: PlanKind;
  billing_interval: BillingInterval;
  price_cents: string | number;
  currency: string;
  trial_scope: TrialScope;
  trial_days: number;
  grace_days: number;
  seat_scope: SeatScope;
  default_seat_limit: number | null;
  is_all_access: boolean;
  tenant_id: string | null;
  is_active: boolean;
}

export interface PlanModuleMapping {
  readonly moduleId: string;
  readonly moduleKey: string;
  readonly seatLimit: number | null;
}

export interface PlanFeatureMapping {
  readonly featureId: string;
  readonly featureKey: string;
  readonly enabled: boolean;
  readonly limitValue: number | null;
}

export interface AddonCatalogItem {
  readonly id: string;
  readonly addonCode: string;
  readonly displayName: string;
  readonly moduleId: string | null;
  readonly featureId: string | null;
  readonly featureKey: string | null;
  readonly addonKind: AddonKind;
  readonly meterKey: string | null;
  readonly grantQuantity: number | null;
  readonly priceCents: number;
  readonly currency: string;
  readonly isActive: boolean;
}

@Injectable()
export class CatalogRepository {
  constructor(private readonly dbPool: DatabasePoolService) {}

  private exec(tx?: QueryExecutor): QueryExecutor {
    return tx ?? { query: (sql, params = []) => this.dbPool.queryUnscoped(sql, params) };
  }

  async listActiveModules(tx?: QueryExecutor): Promise<ModuleCatalogItem[]> {
    const res = await this.exec(tx).query<ModuleRow>(
      `SELECT id, module_key, display_name, description, lifecycle_status, is_core, sort_order
         FROM public.module_catalog
        WHERE lifecycle_status = 'ACTIVE'
        ORDER BY sort_order ASC, module_key ASC`,
    );
    return res.rows.map((r) => this.mapModuleRow(r));
  }

  async listActiveModulesPaginated(
    limit: number,
    offset: number,
    tx?: QueryExecutor,
  ): Promise<{ items: ModuleCatalogItem[]; total: number }> {
    const [countRes, rowsRes] = await Promise.all([
      this.exec(tx).query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM public.module_catalog WHERE lifecycle_status = 'ACTIVE'`,
      ),
      this.exec(tx).query<ModuleRow>(
        `SELECT id, module_key, display_name, description, lifecycle_status, is_core, sort_order
           FROM public.module_catalog
          WHERE lifecycle_status = 'ACTIVE'
          ORDER BY sort_order ASC, module_key ASC
          LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
    ]);
    return {
      items: rowsRes.rows.map((r) => this.mapModuleRow(r)),
      total: Number(countRes.rows[0]?.total ?? '0'),
    };
  }

  async getActiveModuleByKey(
    moduleKey: string,
    tx?: QueryExecutor,
  ): Promise<ModuleCatalogItem | null> {
    const res = await this.exec(tx).query<ModuleRow>(
      `SELECT id, module_key, display_name, description, lifecycle_status, is_core, sort_order
         FROM public.module_catalog
        WHERE module_key = $1
          AND lifecycle_status = 'ACTIVE'`,
      [moduleKey],
    );
    const r = res.rows[0];
    return r ? this.mapModuleRow(r) : null;
  }

  async getActiveModulesByKeys(
    moduleKeys: readonly string[],
    tx?: QueryExecutor,
  ): Promise<ModuleCatalogItem[]> {
    if (moduleKeys.length === 0) return [];
    const res = await this.exec(tx).query<ModuleRow>(
      `SELECT id, module_key, display_name, description, lifecycle_status, is_core, sort_order
         FROM public.module_catalog
        WHERE module_key = ANY($1::text[])
          AND lifecycle_status = 'ACTIVE'`,
      [[...moduleKeys]],
    );
    return res.rows.map((r) => this.mapModuleRow(r));
  }

  async getActiveAddonsByCodes(
    addonCodes: readonly string[],
    tx?: QueryExecutor,
  ): Promise<AddonCatalogItem[]> {
    if (addonCodes.length === 0) return [];
    const res = await this.exec(tx).query<{
      id: string;
      addon_code: string;
      display_name: string;
      module_id: string | null;
      feature_id: string | null;
      feature_key: string | null;
      addon_kind: AddonKind;
      meter_key: string | null;
      grant_quantity: string | number | null;
      price_cents: string | number;
      currency: string;
      is_active: boolean;
    }>(
      `SELECT a.id, a.addon_code, a.display_name, a.module_id, a.feature_id,
              fc.feature_key, a.addon_kind, a.meter_key, a.grant_quantity,
              a.price_cents, a.currency, a.is_active
         FROM public.addons a
         LEFT JOIN public.feature_catalog fc ON fc.id = a.feature_id
        WHERE a.addon_code = ANY($1::text[])
          AND a.is_active = TRUE`,
      [[...addonCodes]],
    );
    return res.rows.map((r) => ({
      id: r.id,
      addonCode: r.addon_code,
      displayName: r.display_name,
      moduleId: r.module_id,
      featureId: r.feature_id,
      featureKey: r.feature_key,
      addonKind: r.addon_kind,
      meterKey: r.meter_key,
      grantQuantity: r.grant_quantity === null ? null : Number(r.grant_quantity),
      priceCents: Number(r.price_cents),
      currency: r.currency,
      isActive: r.is_active,
    }));
  }

  async listActiveFeaturesByModuleId(
    moduleId: string,
    tx?: QueryExecutor,
  ): Promise<FeatureCatalogItem[]> {
    const res = await this.exec(tx).query<FeatureRow>(
      `SELECT fc.id, fc.module_id, fc.feature_key, fc.display_name, fc.description,
              fc.value_type, fc.default_limit, fc.is_active
         FROM public.feature_catalog fc
         JOIN public.module_catalog mc ON mc.id = fc.module_id
        WHERE fc.module_id = $1
          AND fc.is_active = TRUE
          AND mc.lifecycle_status = 'ACTIVE'
        ORDER BY fc.feature_key ASC`,
      [moduleId],
    );
    return res.rows.map((r) => this.mapFeatureRow(r));
  }

  async listActiveFeatures(tx?: QueryExecutor): Promise<FeatureCatalogItem[]> {
    const res = await this.exec(tx).query<FeatureRow>(
      `SELECT fc.id, fc.module_id, fc.feature_key, fc.display_name, fc.description,
              fc.value_type, fc.default_limit, fc.is_active
         FROM public.feature_catalog fc
         JOIN public.module_catalog mc ON mc.id = fc.module_id
        WHERE fc.is_active = TRUE
          AND mc.lifecycle_status = 'ACTIVE'
        ORDER BY fc.feature_key ASC`,
    );
    return res.rows.map((r) => this.mapFeatureRow(r));
  }

  async listActiveFeaturesPaginated(
    limit: number,
    offset: number,
    moduleKey?: string,
    tx?: QueryExecutor,
  ): Promise<{ items: FeatureCatalogItem[]; total: number }> {
    const params: unknown[] = moduleKey ? [moduleKey] : [];
    const whereClause = moduleKey
      ? `WHERE fc.is_active = TRUE AND mc.lifecycle_status = 'ACTIVE' AND mc.module_key = $1`
      : `WHERE fc.is_active = TRUE AND mc.lifecycle_status = 'ACTIVE'`;
    const countSql = `SELECT COUNT(*)::text AS total
       FROM public.feature_catalog fc
       JOIN public.module_catalog mc ON mc.id = fc.module_id
      ${whereClause}`;
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const dataSql = `SELECT fc.id, fc.module_id, fc.feature_key, fc.display_name, fc.description,
              fc.value_type, fc.default_limit, fc.is_active
         FROM public.feature_catalog fc
         JOIN public.module_catalog mc ON mc.id = fc.module_id
        ${whereClause}
        ORDER BY fc.feature_key ASC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
    const [countRes, rowsRes] = await Promise.all([
      this.exec(tx).query<{ total: string }>(countSql, params),
      this.exec(tx).query<FeatureRow>(dataSql, [...params, limit, offset]),
    ]);
    return {
      items: rowsRes.rows.map((r) => this.mapFeatureRow(r)),
      total: Number(countRes.rows[0]?.total ?? '0'),
    };
  }

  async getActiveFeatureWithModuleKey(
    featureKey: string,
    tx?: QueryExecutor,
  ): Promise<{ feature: FeatureCatalogItem; moduleKey: string } | null> {
    const res = await this.exec(tx).query<FeatureRow & { module_key: string }>(
      `SELECT fc.id, fc.module_id, fc.feature_key, fc.display_name, fc.description,
              fc.value_type, fc.default_limit, fc.is_active, mc.module_key
         FROM public.feature_catalog fc
         JOIN public.module_catalog mc ON mc.id = fc.module_id
        WHERE fc.feature_key = $1
          AND fc.is_active = TRUE
          AND mc.lifecycle_status = 'ACTIVE'`,
      [featureKey],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      feature: this.mapFeatureRow(r),
      moduleKey: r.module_key,
    };
  }

  async listActiveCatalogPlansPaginated(
    limit: number,
    offset: number,
    tx?: QueryExecutor,
  ): Promise<{ items: PlanDefinition[]; total: number }> {
    const [countRes, rowsRes] = await Promise.all([
      this.exec(tx).query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM public.plans WHERE is_active = TRUE AND tenant_id IS NULL`,
      ),
      this.exec(tx).query<PlanRow>(
        `SELECT id, plan_code, version, name, description, plan_kind, billing_interval,
                price_cents, currency, trial_scope, trial_days, grace_days, seat_scope,
                default_seat_limit, is_all_access, tenant_id, is_active
           FROM public.plans
          WHERE is_active = TRUE AND tenant_id IS NULL
          ORDER BY plan_code ASC, version DESC
          LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
    ]);
    return {
      items: rowsRes.rows.map((r) => this.mapPlanRow(r)),
      total: Number(countRes.rows[0]?.total ?? '0'),
    };
  }

  async getActiveCatalogPlanById(
    planId: string,
    tx?: QueryExecutor,
  ): Promise<PlanDefinition | null> {
    const res = await this.exec(tx).query<PlanRow>(
      `SELECT id, plan_code, version, name, description, plan_kind, billing_interval,
              price_cents, currency, trial_scope, trial_days, grace_days, seat_scope,
              default_seat_limit, is_all_access, tenant_id, is_active
         FROM public.plans
        WHERE id = $1
          AND is_active = TRUE
          AND tenant_id IS NULL`,
      [planId],
    );
    const r = res.rows[0];
    return r ? this.mapPlanRow(r) : null;
  }

  private mapModuleRow(r: ModuleRow): ModuleCatalogItem {
    return {
      id: r.id,
      moduleKey: r.module_key,
      displayName: r.display_name,
      description: r.description,
      lifecycleStatus: r.lifecycle_status,
      isCore: r.is_core,
      sortOrder: r.sort_order,
    };
  }

  private mapFeatureRow(r: FeatureRow): FeatureCatalogItem {
    return {
      id: r.id,
      moduleId: r.module_id,
      featureKey: r.feature_key,
      displayName: r.display_name,
      description: r.description,
      valueType: r.value_type,
      defaultLimit: r.default_limit === null ? null : Number(r.default_limit),
      isActive: r.is_active,
    };
  }

  private mapPlanRow(r: PlanRow): PlanDefinition {
    return {
      id: r.id,
      planCode: r.plan_code,
      version: r.version,
      name: r.name,
      description: r.description,
      planKind: r.plan_kind,
      billingInterval: r.billing_interval,
      priceCents: Number(r.price_cents),
      currency: r.currency,
      trialScope: r.trial_scope,
      trialDays: r.trial_days,
      graceDays: r.grace_days,
      seatScope: r.seat_scope,
      defaultSeatLimit: r.default_seat_limit,
      isAllAccess: r.is_all_access,
      tenantId: r.tenant_id,
      isActive: r.is_active,
    };
  }

  async listActivePlans(tx?: QueryExecutor): Promise<PlanDefinition[]> {
    const res = await this.exec(tx).query<PlanRow>(
      `SELECT id, plan_code, version, name, description, plan_kind, billing_interval,
              price_cents, currency, trial_scope, trial_days, grace_days, seat_scope,
              default_seat_limit, is_all_access, tenant_id, is_active
         FROM public.plans
        WHERE is_active = TRUE
        ORDER BY plan_code ASC, version DESC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      planCode: r.plan_code,
      version: r.version,
      name: r.name,
      description: r.description,
      planKind: r.plan_kind,
      billingInterval: r.billing_interval,
      priceCents: Number(r.price_cents),
      currency: r.currency,
      trialScope: r.trial_scope,
      trialDays: r.trial_days,
      graceDays: r.grace_days,
      seatScope: r.seat_scope,
      defaultSeatLimit: r.default_seat_limit,
      isAllAccess: r.is_all_access,
      tenantId: r.tenant_id,
      isActive: r.is_active,
    }));
  }

  async getPlanById(planId: string, tx?: QueryExecutor): Promise<PlanDefinition | null> {
    const res = await this.exec(tx).query<PlanRow>(
      `SELECT id, plan_code, version, name, description, plan_kind, billing_interval,
              price_cents, currency, trial_scope, trial_days, grace_days, seat_scope,
              default_seat_limit, is_all_access, tenant_id, is_active
         FROM public.plans
        WHERE id = $1`,
      [planId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      planCode: r.plan_code,
      version: r.version,
      name: r.name,
      description: r.description,
      planKind: r.plan_kind,
      billingInterval: r.billing_interval,
      priceCents: Number(r.price_cents),
      currency: r.currency,
      trialScope: r.trial_scope,
      trialDays: r.trial_days,
      graceDays: r.grace_days,
      seatScope: r.seat_scope,
      defaultSeatLimit: r.default_seat_limit,
      isAllAccess: r.is_all_access,
      tenantId: r.tenant_id,
      isActive: r.is_active,
    };
  }

  async listPlanModules(planId: string, tx?: QueryExecutor): Promise<PlanModuleMapping[]> {
    const res = await this.exec(tx).query<{
      module_id: string;
      module_key: string;
      seat_limit: number | null;
    }>(
      `SELECT pm.module_id, mc.module_key, pm.seat_limit
         FROM public.plan_modules pm
         JOIN public.module_catalog mc ON mc.id = pm.module_id
        WHERE pm.plan_id = $1
          AND mc.lifecycle_status = 'ACTIVE'
        ORDER BY mc.sort_order ASC, mc.module_key ASC`,
      [planId],
    );
    return res.rows.map((r) => ({
      moduleId: r.module_id,
      moduleKey: r.module_key,
      seatLimit: r.seat_limit,
    }));
  }

  async listPlanFeatures(planId: string, tx?: QueryExecutor): Promise<PlanFeatureMapping[]> {
    const res = await this.exec(tx).query<{
      feature_id: string;
      feature_key: string;
      enabled: boolean;
      limit_value: string | number | null;
    }>(
      `SELECT pf.feature_id, fc.feature_key, pf.enabled, pf.limit_value
         FROM public.plan_features pf
         JOIN public.feature_catalog fc ON fc.id = pf.feature_id
         JOIN public.module_catalog mc ON mc.id = fc.module_id
        WHERE pf.plan_id = $1
          AND fc.is_active = TRUE
          AND mc.lifecycle_status = 'ACTIVE'
        ORDER BY fc.feature_key ASC`,
      [planId],
    );
    return res.rows.map((r) => ({
      featureId: r.feature_id,
      featureKey: r.feature_key,
      enabled: r.enabled,
      limitValue: r.limit_value === null ? null : Number(r.limit_value),
    }));
  }

  async listActiveAddons(tx?: QueryExecutor): Promise<AddonCatalogItem[]> {
    const res = await this.exec(tx).query<{
      id: string;
      addon_code: string;
      display_name: string;
      module_id: string | null;
      feature_id: string | null;
      feature_key: string | null;
      addon_kind: AddonKind;
      meter_key: string | null;
      grant_quantity: string | number | null;
      price_cents: string | number;
      currency: string;
      is_active: boolean;
    }>(
      `SELECT a.id, a.addon_code, a.display_name, a.module_id, a.feature_id,
              fc.feature_key, a.addon_kind, a.meter_key, a.grant_quantity,
              a.price_cents, a.currency, a.is_active
         FROM public.addons a
         LEFT JOIN public.feature_catalog fc ON fc.id = a.feature_id
        WHERE a.is_active = TRUE
        ORDER BY a.addon_code ASC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      addonCode: r.addon_code,
      displayName: r.display_name,
      moduleId: r.module_id,
      featureId: r.feature_id,
      featureKey: r.feature_key,
      addonKind: r.addon_kind,
      meterKey: r.meter_key,
      grantQuantity: r.grant_quantity === null ? null : Number(r.grant_quantity),
      priceCents: Number(r.price_cents),
      currency: r.currency,
      isActive: r.is_active,
    }));
  }
}
