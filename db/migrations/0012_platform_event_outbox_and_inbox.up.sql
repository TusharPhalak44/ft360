-- =============================================================================
-- Migration: 0012_platform_event_outbox_and_inbox (UP)
-- Owner Role: ft360_migrator
-- Purpose: Platform P2 — Transactional Domain Event Outbox, Consumer Inbox
--          (Idempotency & Delivery Tracking), FORCE RLS Isolation, and
--          Worker Claim / Lease Recovery / Replay Routines.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. PLATFORM_EVENT_OUTBOX (Transactional Outbox for Cross-Module Events)
-- -----------------------------------------------------------------------------
CREATE TABLE public.platform_event_outbox (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  event_id UUID NOT NULL,
  event_type VARCHAR(160) NOT NULL,
  event_version INTEGER NOT NULL,
  tenant_id UUID NOT NULL,
  organization_id UUID NULL,
  aggregate_type VARCHAR(100) NOT NULL,
  aggregate_id VARCHAR(160) NOT NULL,
  producer_module VARCHAR(100) NOT NULL,
  correlation_id VARCHAR(160) NOT NULL,
  causation_id VARCHAR(160) NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner VARCHAR(160) NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  last_error_code VARCHAR(64) NULL,
  last_error_message VARCHAR(500) NULL,
  published_at TIMESTAMPTZ NULL,
  dead_lettered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_platform_event_outbox_event_id UNIQUE (event_id),
  CONSTRAINT fk_platform_event_outbox_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT chk_platform_event_outbox_event_type CHECK (
    event_type ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.v[1-9][0-9]*$'
  ),
  CONSTRAINT chk_platform_event_outbox_version CHECK (event_version >= 1),
  CONSTRAINT chk_platform_event_outbox_status CHECK (
    status IN ('PENDING', 'PROCESSING', 'PUBLISHED', 'DEAD_LETTERED')
  ),
  CONSTRAINT chk_platform_event_outbox_attempts CHECK (
    attempt_count >= 0 AND max_attempts >= 1
  ),
  CONSTRAINT chk_platform_event_outbox_payload_object CHECK (
    jsonb_typeof(payload) = 'object'
  ),
  CONSTRAINT chk_platform_event_outbox_metadata_object CHECK (
    jsonb_typeof(metadata) = 'object'
  )
);

CREATE INDEX idx_platform_event_outbox_claimable
  ON public.platform_event_outbox (status, available_at ASC, created_at ASC)
  WHERE status IN ('PENDING', 'PROCESSING');

CREATE INDEX idx_platform_event_outbox_tenant_created
  ON public.platform_event_outbox (tenant_id, created_at DESC);

CREATE INDEX idx_platform_event_outbox_correlation
  ON public.platform_event_outbox (correlation_id);

CREATE TRIGGER trg_platform_event_outbox_updated_at
  BEFORE UPDATE ON public.platform_event_outbox
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.platform_event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_event_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_platform_event_outbox ON public.platform_event_outbox
  FOR ALL
  TO ft360_migrator
  USING (true)
  WITH CHECK (true);

CREATE POLICY platform_event_outbox_tenant_select ON public.platform_event_outbox
  FOR SELECT
  TO ft360_app
  USING (
    tenant_id = public.app_current_tenant_id()
    OR public.app_is_super_admin()
  );

CREATE POLICY platform_event_outbox_tenant_insert ON public.platform_event_outbox
  FOR INSERT
  TO ft360_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND tenant_id IS NOT NULL
  );

CREATE POLICY platform_event_outbox_super_update ON public.platform_event_outbox
  FOR UPDATE
  TO ft360_app
  USING (public.app_is_super_admin())
  WITH CHECK (public.app_is_super_admin());

GRANT SELECT, INSERT, UPDATE ON public.platform_event_outbox TO ft360_app;

-- -----------------------------------------------------------------------------
-- 2. PLATFORM_EVENT_INBOX (Consumer Idempotency & Delivery Tracking)
-- -----------------------------------------------------------------------------
CREATE TABLE public.platform_event_inbox (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  tenant_id UUID NOT NULL,
  event_id UUID NOT NULL,
  event_type VARCHAR(160) NOT NULL,
  consumer_name VARCHAR(160) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PROCESSING',
  attempt_count INTEGER NOT NULL DEFAULT 1,
  correlation_id VARCHAR(160) NOT NULL,
  last_error_code VARCHAR(64) NULL,
  last_error_message VARCHAR(500) NULL,
  processed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_platform_event_inbox_event_consumer UNIQUE (event_id, consumer_name),
  CONSTRAINT fk_platform_event_inbox_tenant
    FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT chk_platform_event_inbox_status CHECK (
    status IN ('PROCESSING', 'PROCESSED', 'FAILED')
  ),
  CONSTRAINT chk_platform_event_inbox_attempt_count CHECK (attempt_count >= 1)
);

CREATE INDEX idx_platform_event_inbox_tenant_created
  ON public.platform_event_inbox (tenant_id, created_at DESC);

CREATE INDEX idx_platform_event_inbox_consumer_status
  ON public.platform_event_inbox (consumer_name, status, updated_at DESC);

CREATE TRIGGER trg_platform_event_inbox_updated_at
  BEFORE UPDATE ON public.platform_event_inbox
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_set_updated_at();

ALTER TABLE public.platform_event_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_event_inbox FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all_platform_event_inbox ON public.platform_event_inbox
  FOR ALL
  TO ft360_migrator
  USING (true)
  WITH CHECK (true);

CREATE POLICY platform_event_inbox_tenant_select ON public.platform_event_inbox
  FOR SELECT
  TO ft360_app
  USING (
    tenant_id = public.app_current_tenant_id()
    OR public.app_is_super_admin()
  );

CREATE POLICY platform_event_inbox_tenant_insert ON public.platform_event_inbox
  FOR INSERT
  TO ft360_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND tenant_id IS NOT NULL
  );

CREATE POLICY platform_event_inbox_tenant_update ON public.platform_event_inbox
  FOR UPDATE
  TO ft360_app
  USING (
    tenant_id = public.app_current_tenant_id()
    OR public.app_is_super_admin()
  )
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    OR public.app_is_super_admin()
  );

GRANT SELECT, INSERT, UPDATE ON public.platform_event_inbox TO ft360_app;

-- -----------------------------------------------------------------------------
-- 3. SECURITY DEFINER WORKER & IDEMPOTENCY ROUTINES (Owned by ft360_migrator)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_platform_claim_outbox_events(
  p_worker_id VARCHAR(160),
  p_batch_size INTEGER DEFAULT 25,
  p_lease_seconds INTEGER DEFAULT 60
)
RETURNS SETOF public.platform_event_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_batch INTEGER := GREATEST(1, LEAST(COALESCE(p_batch_size, 25), 200));
  v_lease_secs INTEGER := GREATEST(5, LEAST(COALESCE(p_lease_seconds, 60), 3600));
BEGIN
  IF NULLIF(btrim(p_worker_id), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: worker_id is required'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH claimable AS (
    SELECT o.id
      FROM public.platform_event_outbox o
     WHERE (
       (o.status = 'PENDING' AND o.available_at <= NOW())
       OR (o.status = 'PROCESSING' AND o.lease_expires_at IS NOT NULL AND o.lease_expires_at < NOW())
     )
     ORDER BY o.available_at ASC, o.created_at ASC
     LIMIT v_batch
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.platform_event_outbox o
     SET status = 'PROCESSING',
         attempt_count = o.attempt_count + 1,
         lease_owner = p_worker_id,
         lease_expires_at = NOW() + make_interval(secs => v_lease_secs),
         updated_at = NOW()
    FROM claimable c
   WHERE o.id = c.id
  RETURNING o.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_platform_mark_outbox_published(
  p_outbox_id UUID,
  p_worker_id VARCHAR(160)
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE public.platform_event_outbox
     SET status = 'PUBLISHED',
         published_at = NOW(),
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = NULL,
         last_error_message = NULL,
         updated_at = NOW()
   WHERE id = p_outbox_id
     AND status = 'PROCESSING'
     AND (lease_owner = p_worker_id OR p_worker_id IS NULL);

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_platform_mark_outbox_failed(
  p_outbox_id UUID,
  p_worker_id VARCHAR(160),
  p_error_code VARCHAR(64),
  p_error_message VARCHAR(500),
  p_backoff_seconds INTEGER DEFAULT 15
)
RETURNS VARCHAR(24)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_new_status VARCHAR(24);
  v_backoff INTEGER := GREATEST(1, LEAST(COALESCE(p_backoff_seconds, 15), 86400));
BEGIN
  UPDATE public.platform_event_outbox
     SET status = CASE
           WHEN attempt_count >= max_attempts THEN 'DEAD_LETTERED'
           ELSE 'PENDING'
         END,
         available_at = CASE
           WHEN attempt_count >= max_attempts THEN available_at
           ELSE NOW() + make_interval(secs => v_backoff)
         END,
         dead_lettered_at = CASE
           WHEN attempt_count >= max_attempts THEN NOW()
           ELSE NULL
         END,
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = LEFT(COALESCE(NULLIF(btrim(p_error_code), ''), 'DISPATCH_ERROR'), 64),
         last_error_message = LEFT(COALESCE(p_error_message, 'Unknown dispatch failure'), 500),
         updated_at = NOW()
   WHERE id = p_outbox_id
     AND status = 'PROCESSING'
     AND (lease_owner = p_worker_id OR p_worker_id IS NULL)
  RETURNING status INTO v_new_status;

  RETURN v_new_status;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_platform_replay_outbox_event(
  p_outbox_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE public.platform_event_outbox
     SET status = 'PENDING',
         attempt_count = 0,
         available_at = NOW(),
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = NULL,
         last_error_message = NULL,
         dead_lettered_at = NULL,
         updated_at = NOW()
   WHERE id = p_outbox_id
     AND status IN ('DEAD_LETTERED', 'PENDING');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_platform_begin_event_consumption(
  p_tenant_id UUID,
  p_event_id UUID,
  p_event_type VARCHAR(160),
  p_consumer_name VARCHAR(160),
  p_correlation_id VARCHAR(160)
)
RETURNS VARCHAR(24)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_existing_status VARCHAR(24);
BEGIN
  IF p_tenant_id IS NULL OR p_event_id IS NULL OR NULLIF(btrim(p_consumer_name), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: tenant_id, event_id, and consumer_name are required'
      USING ERRCODE = '22023';
  END IF;

  SELECT status
    INTO v_existing_status
    FROM public.platform_event_inbox
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name
   FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.platform_event_inbox (
      tenant_id,
      event_id,
      event_type,
      consumer_name,
      status,
      attempt_count,
      correlation_id
    ) VALUES (
      p_tenant_id,
      p_event_id,
      p_event_type,
      p_consumer_name,
      'PROCESSING',
      1,
      COALESCE(NULLIF(btrim(p_correlation_id), ''), p_event_id::text)
    );
    RETURN 'ACQUIRED';
  END IF;

  IF v_existing_status = 'PROCESSED' THEN
    RETURN 'ALREADY_PROCESSED';
  END IF;

  UPDATE public.platform_event_inbox
     SET status = 'PROCESSING',
         attempt_count = attempt_count + 1,
         last_error_code = NULL,
         last_error_message = NULL,
         updated_at = NOW()
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name;

  RETURN 'ACQUIRED';
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_platform_complete_event_consumption(
  p_event_id UUID,
  p_consumer_name VARCHAR(160)
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE public.platform_event_inbox
     SET status = 'PROCESSED',
         processed_at = NOW(),
         last_error_code = NULL,
         last_error_message = NULL,
         updated_at = NOW()
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_platform_fail_event_consumption(
  p_event_id UUID,
  p_consumer_name VARCHAR(160),
  p_error_code VARCHAR(64),
  p_error_message VARCHAR(500)
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE public.platform_event_inbox
     SET status = 'FAILED',
         last_error_code = LEFT(COALESCE(NULLIF(btrim(p_error_code), ''), 'CONSUMER_ERROR'), 64),
         last_error_message = LEFT(COALESCE(p_error_message, 'Unknown consumer failure'), 500),
         updated_at = NOW()
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_platform_claim_outbox_events(VARCHAR, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_mark_outbox_published(UUID, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_mark_outbox_failed(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_replay_outbox_event(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.fn_platform_claim_outbox_events(VARCHAR, INTEGER, INTEGER) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_mark_outbox_published(UUID, VARCHAR) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_mark_outbox_failed(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_replay_outbox_event(UUID) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, VARCHAR) TO ft360_app;
