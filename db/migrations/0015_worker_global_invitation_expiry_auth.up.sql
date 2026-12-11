-- =============================================================================
-- Migration: 0015_worker_global_invitation_expiry_auth (UP)
-- Owner Role: ft360_migrator
-- Purpose:
--   Eliminate custom GUC (`app.is_super_admin`) trust for global scheduled
--   invitation expiry in `fn_tenant_expire_stale_invitations(UUID, INTEGER)`.
--   - Global sweep (`p_tenant_id IS NULL`) is restricted strictly to genuine
--     PostgreSQL database roles `ft360_worker` and `ft360_migrator`.
--   - `ft360_app` cannot perform global expiry even if it sets
--     `app.is_super_admin = 'true'`.
--   - Tenant-scoped expiry (`p_tenant_id IS NOT NULL`) preserves existing
--     `tenant:invitations:manage` authorization for `ft360_app`.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.fn_tenant_expire_stale_invitations(
  p_tenant_id UUID DEFAULT NULL,
  p_batch_size INTEGER DEFAULT 100
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_limit INTEGER := GREATEST(1, LEAST(500, COALESCE(p_batch_size, 100)));
  v_expired_count INTEGER := 0;
BEGIN
  IF p_tenant_id IS NOT NULL THEN
    IF session_user NOT IN ('ft360_migrator', 'ft360_worker')
       AND (
         v_current_tid IS NULL
         OR v_current_tid <> p_tenant_id
         OR v_current_uid IS NULL
         OR NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:invitations:manage')
       ) THEN
      RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: authorized tenant context required'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF session_user NOT IN ('ft360_worker', 'ft360_migrator') THEN
      RAISE EXCEPTION 'PLATFORM_WORKER_ROLE_REQUIRED: global invitation expiry sweep restricted to ft360_worker or ft360_migrator'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  WITH target_rows AS (
    SELECT ti.id, ti.tenant_id
      FROM public.tenant_invitations ti
     WHERE ti.status = 'PENDING'
       AND ti.expires_at <= NOW()
       AND (p_tenant_id IS NULL OR ti.tenant_id = p_tenant_id)
     ORDER BY ti.expires_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  ),
  upd AS (
    UPDATE public.tenant_invitations ti
       SET status = 'EXPIRED'
      FROM target_rows tr
     WHERE ti.id = tr.id
     RETURNING ti.id, ti.tenant_id
  ),
  wiped AS (
    UPDATE public.auth_email_outbox o
       SET status = 'EXPIRED',
           encrypted_action_token = NULL,
           last_error_code = 'INVITATION_EXPIRED'
      FROM upd
     WHERE o.tenant_id = upd.tenant_id
       AND o.invitation_id = upd.id
       AND o.status IN ('PENDING', 'FAILED_RETRYABLE')
  )
  SELECT COUNT(*)::integer INTO v_expired_count FROM upd;

  RETURN COALESCE(v_expired_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) TO ft360_app, ft360_worker;
