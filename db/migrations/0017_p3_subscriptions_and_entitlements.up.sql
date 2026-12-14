-- =============================================================================
-- Migration: 0017_p3_subscriptions_and_entitlements (UP)
-- Owner Role: ft360_migrator
-- Purpose:
--   P3-01 Tenant-owned Subscriptions, Module Subscription Items, Subscription
--   Add-ons, Materialized Organization Entitlements, Overrides & History.
--   All tables enforce FORCE ROW LEVEL SECURITY via app_current_tenant_id().
-- =============================================================================

-- 1. SUBSCRIPTIONS
CREATE TABLE public.subscriptions (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  plan_id UUID NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'TRIALING',
  current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  current_period_end TIMESTAMPTZ NOT NULL,
  trial_ends_at TIMESTAMPTZ NULL,
  grace_ends_at TIMESTAMPTZ NULL,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_at TIMESTAMPTZ NULL,
  pending_plan_id UUID NULL,
  version INTEGER NOT NULL DEFAULT 1,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_subscriptions_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT fk_subscriptions_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_subscriptions_plan
    FOREIGN KEY (plan_id) REFERENCES public.plans(id) ON DELETE RESTRICT,
  CONSTRAINT fk_subscriptions_pending_plan
    FOREIGN KEY (pending_plan_id) REFERENCES public.plans(id) ON DELETE RESTRICT,
  CONSTRAINT chk_subscriptions_status CHECK (
    status IN ('TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELLED', 'EXPIRED')
  ),
  CONSTRAINT chk_subscriptions_version CHECK (version >= 1)
);

CREATE UNIQUE INDEX uq_subscriptions_one_active_per_tenant
  ON public.subscriptions (tenant_id)
  WHERE status IN ('TRIALING', 'ACTIVE', 'PAST_DUE');

CREATE INDEX idx_subscriptions_tenant_status
  ON public.subscriptions (tenant_id, status, created_at DESC);

CREATE INDEX idx_subscriptions_expiry_sweep
  ON public.subscriptions (status, trial_ends_at, grace_ends_at, current_period_end)
  WHERE status IN ('TRIALING', 'PAST_DUE');

CREATE TRIGGER trg_subscriptions_updated_at
  BEFORE UPDATE ON public.subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_subscriptions ON public.subscriptions
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY subscriptions_tenant_select ON public.subscriptions
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY subscriptions_tenant_insert ON public.subscriptions
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

CREATE POLICY subscriptions_tenant_update ON public.subscriptions
  FOR UPDATE TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
  WITH CHECK (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.subscriptions TO ft360_app;

-- 2. SUBSCRIPTION_ITEMS (Per-Module Independent Lifecycle)
CREATE TABLE public.subscription_items (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  subscription_id UUID NOT NULL,
  module_id UUID NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'TRIALING',
  seat_limit INTEGER NULL,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_sub_items_subscription
    FOREIGN KEY (tenant_id, subscription_id) REFERENCES public.subscriptions(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_sub_items_module
    FOREIGN KEY (module_id) REFERENCES public.module_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT chk_sub_items_status CHECK (
    status IN ('TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELLED', 'EXPIRED')
  ),
  CONSTRAINT chk_sub_items_seat_limit CHECK (seat_limit IS NULL OR seat_limit >= 1)
);

CREATE UNIQUE INDEX uq_sub_items_one_active_module_per_tenant
  ON public.subscription_items (tenant_id, module_id)
  WHERE status IN ('TRIALING', 'ACTIVE', 'PAST_DUE');

CREATE INDEX idx_sub_items_tenant_sub
  ON public.subscription_items (tenant_id, subscription_id, status);

CREATE TRIGGER trg_subscription_items_updated_at
  BEFORE UPDATE ON public.subscription_items
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.subscription_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_items FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_subscription_items ON public.subscription_items
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY subscription_items_tenant_select ON public.subscription_items
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY subscription_items_tenant_insert ON public.subscription_items
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

CREATE POLICY subscription_items_tenant_update ON public.subscription_items
  FOR UPDATE TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
  WITH CHECK (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.subscription_items TO ft360_app;

-- 3. SUBSCRIPTION_ADDONS
CREATE TABLE public.subscription_addons (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  subscription_id UUID NOT NULL,
  addon_id UUID NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_sub_addons_subscription
    FOREIGN KEY (tenant_id, subscription_id) REFERENCES public.subscriptions(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_sub_addons_addon
    FOREIGN KEY (addon_id) REFERENCES public.addons(id) ON DELETE RESTRICT,
  CONSTRAINT chk_sub_addons_quantity CHECK (quantity >= 1),
  CONSTRAINT chk_sub_addons_status CHECK (status IN ('ACTIVE', 'CANCELLED', 'EXPIRED'))
);

CREATE INDEX idx_sub_addons_tenant_sub ON public.subscription_addons (tenant_id, subscription_id, status);

CREATE TRIGGER trg_subscription_addons_updated_at
  BEFORE UPDATE ON public.subscription_addons
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.subscription_addons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_addons FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_subscription_addons ON public.subscription_addons
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY subscription_addons_tenant_select ON public.subscription_addons
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY subscription_addons_tenant_insert ON public.subscription_addons
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

CREATE POLICY subscription_addons_tenant_update ON public.subscription_addons
  FOR UPDATE TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
  WITH CHECK (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.subscription_addons TO ft360_app;

-- 4. ORGANIZATION_ENTITLEMENTS (Materialized Effective Snapshot)
CREATE TABLE public.organization_entitlements (
  tenant_id UUID PRIMARY KEY,
  entitlement_version BIGINT NOT NULL DEFAULT 1,
  subscription_status VARCHAR(24) NOT NULL DEFAULT 'NONE',
  modules JSONB NOT NULL DEFAULT '{}'::jsonb,
  features JSONB NOT NULL DEFAULT '{}'::jsonb,
  quotas JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_org_entitlements_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT chk_org_entitlements_version CHECK (entitlement_version >= 1)
);

CREATE TRIGGER trg_organization_entitlements_updated_at
  BEFORE UPDATE ON public.organization_entitlements
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.organization_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_entitlements FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_organization_entitlements ON public.organization_entitlements
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY organization_entitlements_tenant_select ON public.organization_entitlements
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY organization_entitlements_tenant_insert ON public.organization_entitlements
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

CREATE POLICY organization_entitlements_tenant_update ON public.organization_entitlements
  FOR UPDATE TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
  WITH CHECK (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.organization_entitlements TO ft360_app;

-- 5. ENTITLEMENT_OVERRIDES (Platform-Admin Granted, Tenant-Scoped)
CREATE TABLE public.entitlement_overrides (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  module_id UUID NULL,
  feature_id UUID NULL,
  override_kind VARCHAR(24) NOT NULL,
  target_key VARCHAR(120) NOT NULL,
  override_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT NOT NULL,
  granted_by_user_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NULL,
  revoked_at TIMESTAMPTZ NULL,
  correlation_id VARCHAR(160) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_ent_overrides_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_ent_overrides_module
    FOREIGN KEY (module_id) REFERENCES public.module_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT fk_ent_overrides_feature
    FOREIGN KEY (feature_id) REFERENCES public.feature_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT fk_ent_overrides_user
    FOREIGN KEY (granted_by_user_id) REFERENCES public.users(id) ON DELETE RESTRICT,
  CONSTRAINT chk_ent_overrides_kind CHECK (
    override_kind IN ('ENABLE_MODULE', 'DISABLE_MODULE', 'SET_FEATURE', 'SET_SEAT_LIMIT', 'SET_QUOTA')
  )
);

CREATE INDEX idx_ent_overrides_tenant_active
  ON public.entitlement_overrides (tenant_id, target_key)
  WHERE revoked_at IS NULL;

CREATE TRIGGER trg_entitlement_overrides_updated_at
  BEFORE UPDATE ON public.entitlement_overrides
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.entitlement_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entitlement_overrides FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_entitlement_overrides ON public.entitlement_overrides
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY entitlement_overrides_tenant_select ON public.entitlement_overrides
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY entitlement_overrides_super_admin_insert ON public.entitlement_overrides
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY entitlement_overrides_super_admin_update ON public.entitlement_overrides
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.entitlement_overrides TO ft360_app;

-- 6. SUBSCRIPTION_HISTORY (Immutable Append-Only Ledger)
CREATE TABLE public.subscription_history (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  subscription_id UUID NOT NULL,
  event_type VARCHAR(80) NOT NULL,
  previous_state JSONB NULL,
  new_state JSONB NOT NULL,
  actor_user_id UUID NULL,
  correlation_id VARCHAR(160) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_sub_history_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_sub_history_subscription
    FOREIGN KEY (tenant_id, subscription_id) REFERENCES public.subscriptions(tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_sub_history_tenant_created
  ON public.subscription_history (tenant_id, created_at DESC);

ALTER TABLE public.subscription_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_history FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_subscription_history ON public.subscription_history
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY subscription_history_tenant_select ON public.subscription_history
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY subscription_history_tenant_insert ON public.subscription_history
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

GRANT SELECT, INSERT ON public.subscription_history TO ft360_app;
