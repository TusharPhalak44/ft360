-- =============================================================================
-- Migration: 0018_p3_usage_metering_and_worker_sweeps (UP)
-- Owner Role: ft360_migrator
-- Purpose:
--   P3-01 Usage Metering Foundations, Idempotent Billing Event Receipts
--   (Platform-controlled operational table), and Worker-Only Trial / Grace
--   Sweep Routine gated strictly on PostgreSQL role `ft360_worker`.
-- =============================================================================

-- 1. USAGE_METERS (Tenant-Owned Aggregated Counters)
CREATE TABLE public.usage_meters (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  module_id UUID NOT NULL,
  meter_key VARCHAR(100) NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  used_amount BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_usage_meters_tenant_key_period UNIQUE (tenant_id, meter_key, period_start),
  CONSTRAINT fk_usage_meters_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_usage_meters_module
    FOREIGN KEY (module_id) REFERENCES public.module_catalog(id) ON DELETE RESTRICT,
  CONSTRAINT chk_usage_meters_non_negative CHECK (used_amount >= 0),
  CONSTRAINT chk_usage_meters_period CHECK (period_end > period_start)
);

CREATE INDEX idx_usage_meters_tenant_period
  ON public.usage_meters (tenant_id, period_start DESC);

CREATE TRIGGER trg_usage_meters_updated_at
  BEFORE UPDATE ON public.usage_meters
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.usage_meters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_meters FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_usage_meters ON public.usage_meters
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY usage_meters_tenant_select ON public.usage_meters
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY usage_meters_tenant_insert ON public.usage_meters
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

CREATE POLICY usage_meters_tenant_update ON public.usage_meters
  FOR UPDATE TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin())
  WITH CHECK (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.usage_meters TO ft360_app;

-- 2. USAGE_RECORDS (Tenant-Owned Append-Only Idempotent Usage Ledger)
CREATE TABLE public.usage_records (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  meter_key VARCHAR(100) NOT NULL,
  idempotency_key VARCHAR(160) NOT NULL,
  delta BIGINT NOT NULL,
  actor_user_id UUID NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_usage_records_idempotency UNIQUE (tenant_id, meter_key, idempotency_key),
  CONSTRAINT fk_usage_records_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT chk_usage_records_delta_nonzero CHECK (delta <> 0)
);

CREATE INDEX idx_usage_records_tenant_time
  ON public.usage_records (tenant_id, recorded_at DESC);

ALTER TABLE public.usage_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_records FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_usage_records ON public.usage_records
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY usage_records_tenant_select ON public.usage_records
  FOR SELECT TO ft360_app
  USING (tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin());

CREATE POLICY usage_records_tenant_insert ON public.usage_records
  FOR INSERT TO ft360_app
  WITH CHECK (
    (tenant_id = public.app_current_tenant_id() AND tenant_id IS NOT NULL)
    OR public.app_is_super_admin()
  );

GRANT SELECT, INSERT ON public.usage_records TO ft360_app;

-- 3. BILLING_EVENTS (Platform-Controlled Operational Table — NO Tenant-Equality RLS)
CREATE TABLE public.billing_events (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  provider VARCHAR(40) NOT NULL,
  external_event_id VARCHAR(160) NOT NULL,
  tenant_id UUID NULL,
  event_type VARCHAR(120) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'RECEIVED',
  error_message VARCHAR(500) NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_billing_events_provider_external UNIQUE (provider, external_event_id),
  CONSTRAINT fk_billing_events_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE SET NULL,
  CONSTRAINT chk_billing_events_status CHECK (
    status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')
  )
);

CREATE INDEX idx_billing_events_tenant_status
  ON public.billing_events (tenant_id, status, received_at DESC);

ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_billing_events ON public.billing_events
  FOR ALL TO ft360_migrator USING (true) WITH CHECK (true);

CREATE POLICY billing_events_platform_admin_all ON public.billing_events
  FOR ALL TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.billing_events TO ft360_app;

-- 4. WORKER-ONLY TRIAL & GRACE EXPIRY SWEEP (Strict ft360_worker Identity)
CREATE OR REPLACE FUNCTION public.fn_worker_sweep_expired_subscriptions(
  p_batch_size INTEGER DEFAULT 100
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := GREATEST(1, LEAST(500, COALESCE(p_batch_size, 100)));
  v_transitioned INTEGER := 0;
BEGIN
  IF session_user NOT IN ('ft360_worker', 'ft360_migrator') THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_ROLE_REQUIRED: database role ft360_worker required'
      USING ERRCODE = '42501';
  END IF;

  WITH target_subs AS (
    SELECT s.id,
           s.tenant_id,
           CASE
             WHEN s.status = 'TRIALING' THEN 'EXPIRED'
             ELSE 'SUSPENDED'
           END AS next_status
      FROM public.subscriptions s
     WHERE (s.status = 'TRIALING' AND s.trial_ends_at IS NOT NULL AND s.trial_ends_at <= NOW())
        OR (s.status = 'PAST_DUE' AND s.grace_ends_at IS NOT NULL AND s.grace_ends_at <= NOW())
     ORDER BY COALESCE(s.trial_ends_at, s.grace_ends_at) ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  ),
  upd_subs AS (
    UPDATE public.subscriptions s
       SET status = ts.next_status,
           version = s.version + 1,
           updated_at = NOW()
      FROM target_subs ts
     WHERE s.id = ts.id
     RETURNING s.id, s.tenant_id, ts.next_status
  ),
  upd_items AS (
    UPDATE public.subscription_items si
       SET status = us.next_status,
           updated_at = NOW()
      FROM upd_subs us
     WHERE si.tenant_id = us.tenant_id
       AND si.subscription_id = us.id
       AND si.status IN ('TRIALING', 'ACTIVE', 'PAST_DUE')
  )
  SELECT COUNT(*)::integer INTO v_transitioned FROM upd_subs;

  RETURN COALESCE(v_transitioned, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_worker_sweep_expired_subscriptions(INTEGER) FROM PUBLIC, ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_worker_sweep_expired_subscriptions(INTEGER) TO ft360_worker;
