-- =============================================================================
-- Migration: 0013_platform_event_security_and_inbox_lease (DOWN)
-- =============================================================================

DROP FUNCTION IF EXISTS public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, UUID, VARCHAR, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_complete_event_consumption(UUID, VARCHAR, VARCHAR, UUID);
DROP FUNCTION IF EXISTS public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, INTEGER);

DROP INDEX IF EXISTS public.idx_platform_event_inbox_active_lease;

ALTER TABLE public.platform_event_inbox
  DROP COLUMN IF EXISTS lease_token,
  DROP COLUMN IF EXISTS lease_expires_at,
  DROP COLUMN IF EXISTS lease_owner;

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

REVOKE ALL ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, VARCHAR) TO ft360_app;

DROP FUNCTION IF EXISTS public.app_is_platform_worker();
