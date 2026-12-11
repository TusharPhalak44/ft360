-- =============================================================================
-- Migration: 0013_platform_event_security_and_inbox_lease (UP)
-- Owner Role: ft360_migrator
-- Purpose:
--   1. Add inbox consumer lease columns (lease_owner, lease_expires_at,
--      lease_token) to prevent concurrent duplicate consumer execution and
--      fence stale workers after lease expiry.
--   2. Add app_is_platform_worker() helper and enforce worker/platform-admin
--      context guards inside all SECURITY DEFINER fn_platform_* outbox/inbox
--      routines so normal HTTP tenant/unscoped sessions fail closed (42501).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. WORKER CONTEXT HELPER
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_is_platform_worker()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(current_setting('app.is_platform_worker', true) = 'true', false);
$$;

REVOKE ALL ON FUNCTION public.app_is_platform_worker() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_is_platform_worker() TO ft360_app;

-- -----------------------------------------------------------------------------
-- 2. INBOX CONSUMER LEASE COLUMNS & INDEX
-- -----------------------------------------------------------------------------
ALTER TABLE public.platform_event_inbox
  ADD COLUMN lease_owner VARCHAR(160) NULL,
  ADD COLUMN lease_expires_at TIMESTAMPTZ NULL,
  ADD COLUMN lease_token UUID NULL;

CREATE INDEX idx_platform_event_inbox_active_lease
  ON public.platform_event_inbox (event_id, consumer_name, lease_expires_at)
  WHERE status = 'PROCESSING';

-- -----------------------------------------------------------------------------
-- 3. HARDEN OUTBOX SECURITY DEFINER ROUTINES WITH WORKER CONTEXT GUARD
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
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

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
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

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
     AND lease_owner = p_worker_id;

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
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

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
     AND lease_owner = p_worker_id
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
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_ADMIN_OR_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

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

-- -----------------------------------------------------------------------------
-- 4. FENCED INBOX CONSUMER LEASE ACQUISITION, COMPLETION & FAILURE ROUTINES
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_complete_event_consumption(UUID, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, VARCHAR);

CREATE FUNCTION public.fn_platform_begin_event_consumption(
  p_tenant_id UUID,
  p_event_id UUID,
  p_event_type VARCHAR(160),
  p_consumer_name VARCHAR(160),
  p_correlation_id VARCHAR(160),
  p_worker_id VARCHAR(160),
  p_lease_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  acquisition_state VARCHAR(24),
  lease_token UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_existing RECORD;
  v_lease_secs INTEGER := GREATEST(1, LEAST(COALESCE(p_lease_seconds, 60), 3600));
  v_new_token UUID := gen_random_uuid();
BEGIN
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_tenant_id IS NULL
     OR p_event_id IS NULL
     OR NULLIF(btrim(p_consumer_name), '') IS NULL
     OR NULLIF(btrim(p_worker_id), '') IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: tenant_id, event_id, consumer_name, and worker_id are required'
      USING ERRCODE = '22023';
  END IF;

  SELECT i.status, i.lease_expires_at
    INTO v_existing
    FROM public.platform_event_inbox i
   WHERE i.event_id = p_event_id
     AND i.consumer_name = p_consumer_name
   FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.platform_event_inbox (
      tenant_id,
      event_id,
      event_type,
      consumer_name,
      status,
      attempt_count,
      correlation_id,
      lease_owner,
      lease_expires_at,
      lease_token
    ) VALUES (
      p_tenant_id,
      p_event_id,
      p_event_type,
      p_consumer_name,
      'PROCESSING',
      1,
      COALESCE(NULLIF(btrim(p_correlation_id), ''), p_event_id::text),
      p_worker_id,
      NOW() + make_interval(secs => v_lease_secs),
      v_new_token
    );
    RETURN QUERY SELECT 'ACQUIRED'::varchar(24), v_new_token;
    RETURN;
  END IF;

  IF v_existing.status = 'PROCESSED' THEN
    RETURN QUERY SELECT 'ALREADY_PROCESSED'::varchar(24), NULL::uuid;
    RETURN;
  END IF;

  IF v_existing.status = 'PROCESSING'
     AND v_existing.lease_expires_at IS NOT NULL
     AND v_existing.lease_expires_at > NOW() THEN
    RETURN QUERY SELECT 'IN_PROGRESS'::varchar(24), NULL::uuid;
    RETURN;
  END IF;

  UPDATE public.platform_event_inbox
     SET status = 'PROCESSING',
         attempt_count = attempt_count + 1,
         lease_owner = p_worker_id,
         lease_expires_at = NOW() + make_interval(secs => v_lease_secs),
         lease_token = v_new_token,
         last_error_code = NULL,
         last_error_message = NULL,
         updated_at = NOW()
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name;

  RETURN QUERY SELECT 'ACQUIRED'::varchar(24), v_new_token;
END;
$$;

CREATE FUNCTION public.fn_platform_complete_event_consumption(
  p_event_id UUID,
  p_consumer_name VARCHAR(160),
  p_worker_id VARCHAR(160),
  p_lease_token UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_lease_token IS NULL OR NULLIF(btrim(p_worker_id), '') IS NULL THEN
    RETURN FALSE;
  END IF;

  UPDATE public.platform_event_inbox
     SET status = 'PROCESSED',
         processed_at = NOW(),
         lease_owner = NULL,
         lease_expires_at = NULL,
         lease_token = NULL,
         last_error_code = NULL,
         last_error_message = NULL,
         updated_at = NOW()
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name
     AND status = 'PROCESSING'
     AND lease_owner = p_worker_id
     AND lease_token = p_lease_token;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

CREATE FUNCTION public.fn_platform_fail_event_consumption(
  p_event_id UUID,
  p_consumer_name VARCHAR(160),
  p_worker_id VARCHAR(160),
  p_lease_token UUID,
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
  IF session_user <> 'ft360_migrator'
     AND NOT public.app_is_platform_worker()
     AND NOT public.app_is_super_admin() THEN
    RAISE EXCEPTION 'PLATFORM_WORKER_REQUIRED: worker or platform admin context required'
      USING ERRCODE = '42501';
  END IF;

  IF p_lease_token IS NULL OR NULLIF(btrim(p_worker_id), '') IS NULL THEN
    RETURN FALSE;
  END IF;

  UPDATE public.platform_event_inbox
     SET status = 'FAILED',
         lease_owner = NULL,
         lease_expires_at = NULL,
         lease_token = NULL,
         last_error_code = LEFT(COALESCE(NULLIF(btrim(p_error_code), ''), 'CONSUMER_ERROR'), 64),
         last_error_message = LEFT(COALESCE(p_error_message, 'Unknown consumer failure'), 500),
         updated_at = NOW()
   WHERE event_id = p_event_id
     AND consumer_name = p_consumer_name
     AND status = 'PROCESSING'
     AND lease_owner = p_worker_id
     AND lease_token = p_lease_token;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR, VARCHAR, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, UUID, VARCHAR, VARCHAR) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, INTEGER) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR, VARCHAR, UUID) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, UUID, VARCHAR, VARCHAR) TO ft360_app;
