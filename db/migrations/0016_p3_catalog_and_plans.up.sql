-- =============================================================================
-- Migration: 0016_p3_catalog_and_plans (UP)
-- Owner Role: ft360_migrator
-- Purpose:
--   P3-01 Global Module Catalog, Feature Catalog, Plans, Plan Mappings & Add-ons.
--   Platform-owned global tables enforce FORCE RLS with authenticated read-only
--   access (without tenant-equality RLS) and platform super-admin-only writes.
-- =============================================================================

-- 1. MODULE_CATALOG
CREATE TABLE public.module_catalog (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  module_key VARCHAR(64) NOT NULL,
  display_name VARCHAR(120) NOT NULL,
  description TEXT NOT NULL,
  lifecycle_status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  is_core BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_module_catalog_key UNIQUE (module_key),
  CONSTRAINT chk_module_catalog_key_format CHECK (module_key ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT chk_module_catalog_status CHECK (
    lifecycle_status IN ('DRAFT', 'ACTIVE', 'DEPRECATED', 'RETIRED')
  )
);

CREATE INDEX idx_module_catalog_status_sort
  ON public.module_catalog (lifecycle_status, sort_order);

CREATE TRIGGER trg_module_catalog_updated_at
  BEFORE UPDATE ON public.module_catalog
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.module_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.module_catalog FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_module_catalog ON public.module_catalog
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY module_catalog_read_authenticated ON public.module_catalog
  FOR SELECT TO ft360_app, ft360_worker USING (true);

CREATE POLICY module_catalog_super_admin_insert ON public.module_catalog
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY module_catalog_super_admin_update ON public.module_catalog
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.module_catalog TO ft360_app;
GRANT SELECT ON public.module_catalog TO ft360_worker;

-- 2. FEATURE_CATALOG
CREATE TABLE public.feature_catalog (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  module_id UUID NOT NULL,
  feature_key VARCHAR(120) NOT NULL,
  display_name VARCHAR(120) NOT NULL,
  description TEXT NOT NULL,
  value_type VARCHAR(16) NOT NULL DEFAULT 'BOOLEAN',
  default_limit BIGINT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_feature_catalog_key UNIQUE (feature_key),
  CONSTRAINT fk_feature_catalog_module
    FOREIGN KEY (module_id) REFERENCES public.module_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT chk_feature_catalog_key_format CHECK (
    feature_key ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'
  ),
  CONSTRAINT chk_feature_catalog_value_type CHECK (value_type IN ('BOOLEAN', 'LIMIT'))
);

CREATE INDEX idx_feature_catalog_module ON public.feature_catalog (module_id, is_active);

CREATE TRIGGER trg_feature_catalog_updated_at
  BEFORE UPDATE ON public.feature_catalog
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.feature_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_catalog FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_feature_catalog ON public.feature_catalog
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY feature_catalog_read_authenticated ON public.feature_catalog
  FOR SELECT TO ft360_app, ft360_worker USING (true);

CREATE POLICY feature_catalog_super_admin_insert ON public.feature_catalog
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY feature_catalog_super_admin_update ON public.feature_catalog
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.feature_catalog TO ft360_app;
GRANT SELECT ON public.feature_catalog TO ft360_worker;

-- 3. PLANS
CREATE TABLE public.plans (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  plan_code VARCHAR(80) NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  name VARCHAR(160) NOT NULL,
  description TEXT NOT NULL,
  plan_kind VARCHAR(24) NOT NULL,
  billing_interval VARCHAR(24) NOT NULL DEFAULT 'MONTHLY',
  price_cents BIGINT NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  trial_scope VARCHAR(16) NOT NULL DEFAULT 'WORKSPACE',
  trial_days INTEGER NOT NULL DEFAULT 14,
  grace_days INTEGER NOT NULL DEFAULT 7,
  seat_scope VARCHAR(16) NOT NULL DEFAULT 'WORKSPACE',
  default_seat_limit INTEGER NULL,
  is_all_access BOOLEAN NOT NULL DEFAULT FALSE,
  tenant_id UUID NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_plans_code_version UNIQUE (plan_code, version),
  CONSTRAINT fk_plans_custom_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE RESTRICT,
  CONSTRAINT chk_plans_version CHECK (version >= 1),
  CONSTRAINT chk_plans_kind CHECK (
    plan_kind IN ('SINGLE_MODULE', 'BUNDLE', 'ALL_ACCESS', 'CUSTOM')
  ),
  CONSTRAINT chk_plans_interval CHECK (billing_interval IN ('MONTHLY', 'ANNUAL', 'CUSTOM')),
  CONSTRAINT chk_plans_price CHECK (price_cents >= 0),
  CONSTRAINT chk_plans_trial_scope CHECK (trial_scope IN ('WORKSPACE', 'MODULE')),
  CONSTRAINT chk_plans_seat_scope CHECK (seat_scope IN ('WORKSPACE', 'MODULE')),
  CONSTRAINT chk_plans_trial_grace_days CHECK (trial_days >= 0 AND grace_days >= 0),
  CONSTRAINT chk_plans_seat_limit CHECK (default_seat_limit IS NULL OR default_seat_limit >= 1)
);

CREATE INDEX idx_plans_active_kind ON public.plans (is_active, plan_kind);
CREATE INDEX idx_plans_custom_tenant ON public.plans (tenant_id) WHERE tenant_id IS NOT NULL;

CREATE TRIGGER trg_plans_updated_at
  BEFORE UPDATE ON public.plans
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plans FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_plans ON public.plans
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY plans_read_scoped ON public.plans
  FOR SELECT TO ft360_app, ft360_worker
  USING (
    tenant_id IS NULL
    OR tenant_id = public.app_current_tenant_id()
    OR public.app_is_super_admin()
  );

CREATE POLICY plans_super_admin_insert ON public.plans
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY plans_super_admin_update ON public.plans
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.plans TO ft360_app;
GRANT SELECT ON public.plans TO ft360_worker;

-- 4. PLAN_MODULES
CREATE TABLE public.plan_modules (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  plan_id UUID NOT NULL,
  module_id UUID NOT NULL,
  seat_limit INTEGER NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_plan_modules_plan_module UNIQUE (plan_id, module_id),
  CONSTRAINT fk_plan_modules_plan
    FOREIGN KEY (plan_id) REFERENCES public.plans(id) ON DELETE RESTRICT,
  CONSTRAINT fk_plan_modules_module
    FOREIGN KEY (module_id) REFERENCES public.module_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT chk_plan_modules_seat_limit CHECK (seat_limit IS NULL OR seat_limit >= 1)
);

CREATE INDEX idx_plan_modules_plan ON public.plan_modules (plan_id);

ALTER TABLE public.plan_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_modules FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_plan_modules ON public.plan_modules
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY plan_modules_read_scoped ON public.plan_modules
  FOR SELECT TO ft360_app, ft360_worker
  USING (
    EXISTS (
      SELECT 1 FROM public.plans p
       WHERE p.id = plan_id
         AND (p.tenant_id IS NULL OR p.tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
    )
  );

CREATE POLICY plan_modules_super_admin_insert ON public.plan_modules
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY plan_modules_super_admin_update ON public.plan_modules
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.plan_modules TO ft360_app;
GRANT SELECT ON public.plan_modules TO ft360_worker;

-- 5. PLAN_FEATURES
CREATE TABLE public.plan_features (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  plan_id UUID NOT NULL,
  feature_id UUID NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  limit_value BIGINT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_plan_features_plan_feature UNIQUE (plan_id, feature_id),
  CONSTRAINT fk_plan_features_plan
    FOREIGN KEY (plan_id) REFERENCES public.plans(id) ON DELETE RESTRICT,
  CONSTRAINT fk_plan_features_feature
    FOREIGN KEY (feature_id) REFERENCES public.feature_catalog(id) ON DELETE RESTRICT
);

CREATE INDEX idx_plan_features_plan ON public.plan_features (plan_id);

ALTER TABLE public.plan_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_features FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_plan_features ON public.plan_features
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY plan_features_read_scoped ON public.plan_features
  FOR SELECT TO ft360_app, ft360_worker
  USING (
    EXISTS (
      SELECT 1 FROM public.plans p
       WHERE p.id = plan_id
         AND (p.tenant_id IS NULL OR p.tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
    )
  );

CREATE POLICY plan_features_super_admin_insert ON public.plan_features
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY plan_features_super_admin_update ON public.plan_features
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.plan_features TO ft360_app;
GRANT SELECT ON public.plan_features TO ft360_worker;

-- 6. ADDONS
CREATE TABLE public.addons (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  addon_code VARCHAR(80) NOT NULL,
  display_name VARCHAR(160) NOT NULL,
  description TEXT NOT NULL,
  module_id UUID NULL,
  feature_id UUID NULL,
  addon_kind VARCHAR(24) NOT NULL,
  meter_key VARCHAR(100) NULL,
  grant_quantity BIGINT NULL,
  price_cents BIGINT NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_addons_code UNIQUE (addon_code),
  CONSTRAINT fk_addons_module
    FOREIGN KEY (module_id) REFERENCES public.module_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT fk_addons_feature
    FOREIGN KEY (feature_id) REFERENCES public.feature_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT chk_addons_kind CHECK (addon_kind IN ('FEATURE', 'SEATS', 'QUOTA')),
  CONSTRAINT chk_addons_price CHECK (price_cents >= 0)
);

CREATE INDEX idx_addons_module_active ON public.addons (module_id, is_active);

CREATE TRIGGER trg_addons_updated_at
  BEFORE UPDATE ON public.addons
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.addons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.addons FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_addons ON public.addons
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY addons_read_authenticated ON public.addons
  FOR SELECT TO ft360_app, ft360_worker USING (true);

CREATE POLICY addons_super_admin_insert ON public.addons
  FOR INSERT TO ft360_app WITH CHECK (public.app_is_super_admin());

CREATE POLICY addons_super_admin_update ON public.addons
  FOR UPDATE TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.addons TO ft360_app;
GRANT SELECT ON public.addons TO ft360_worker;

-- 7. SEED CANONICAL MODULE CATALOG
INSERT INTO public.module_catalog (module_key, display_name, description, lifecycle_status, is_core, sort_order)
VALUES
  ('core', 'Core Platform', 'Authentication, tenancy, RBAC, audit, branding, and workspace foundation.', 'ACTIVE', TRUE, 1),
  ('hrms', 'HRMS', 'Human Resource Management System.', 'ACTIVE', FALSE, 2),
  ('crm', 'CRM', 'Customer Relationship Management.', 'ACTIVE', FALSE, 3),
  ('sales', 'Sales Management', 'Pipelines, quotes, and deal execution.', 'ACTIVE', FALSE, 4),
  ('operations', 'Operations Management', 'Operational workflows and service delivery.', 'ACTIVE', FALSE, 5),
  ('projects', 'Project Management', 'Project planning and delivery tracking.', 'ACTIVE', FALSE, 6),
  ('tasks', 'Task Management', 'Task boards and assignments.', 'ACTIVE', FALSE, 7),
  ('finance', 'Finance Management', 'Billing, ledger, and financial operations.', 'ACTIVE', FALSE, 8),
  ('marketing', 'Marketing Management', 'Campaigns and attribution.', 'ACTIVE', FALSE, 9),
  ('support', 'Customer Support', 'Ticketing and SLA management.', 'ACTIVE', FALSE, 10),
  ('inventory', 'Inventory & Resource Management', 'Stock and asset allocation.', 'ACTIVE', FALSE, 11),
  ('automation', 'Workflow Automation', 'Rule-based cross-module automation.', 'ACTIVE', FALSE, 12),
  ('analytics', 'Analytics & Reporting', 'Cross-module reporting and dashboards.', 'ACTIVE', FALSE, 13),
  ('jarvis_ai', 'Jarvis AI', 'AI copilot and intelligence workflows.', 'ACTIVE', FALSE, 14),
  ('integrations', 'Enterprise Integrations', 'External connectors and webhooks.', 'ACTIVE', FALSE, 15)
ON CONFLICT (module_key) DO NOTHING;
