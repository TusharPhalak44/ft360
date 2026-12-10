-- =============================================================================
-- Migration 0011: Tenant-Scoped Invitation Outbox Delivery Status Routine
-- Stage 4D-02 — Workspace Invitations & Mail Outbox Rendering
-- =============================================================================
-- Purpose:
--   Exposes safe, tenant-scoped delivery status metadata (`status`,
--   `attempt_count`, `max_attempts`, `last_error_code`, `last_error_redacted`,
--   `sent_at`) for a workspace invitation without relaxing `FORCE RLS` on
--   `public.auth_email_outbox` or ever exposing `encrypted_action_token`.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.fn_tenant_get_invitation_outbox_status(
  p_tenant_id UUID,
  p_invitation_id UUID
)
RETURNS TABLE (
  outbox_id UUID,
  status VARCHAR(24),
  attempt_count INTEGER,
  max_attempts INTEGER,
  last_error_code VARCHAR(64),
  last_error_redacted VARCHAR(500),
  sent_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_current_tid UUID := public.app_current_tenant_id();
  v_current_uid UUID := public.app_current_user_id();
  v_is_super BOOLEAN := public.app_is_super_admin();
  v_member RECORD;
BEGIN
  IF v_is_super OR v_current_tid IS NULL OR v_current_tid <> p_tenant_id OR v_current_uid IS NULL THEN
    RAISE EXCEPTION 'TENANT_CONTEXT_FORBIDDEN: verified tenant member context required'
      USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_member
    FROM public.fn_verify_tenant_membership(v_current_uid, p_tenant_id);

  IF NOT FOUND
     OR v_member.user_status <> 'ACTIVE'
     OR v_member.membership_status <> 'ACTIVE'
     OR v_member.tenant_status NOT IN ('ACTIVE', 'TRIAL') THEN
    RAISE EXCEPTION 'TENANT_MEMBERSHIP_DENIED: active verified caller in operational tenant required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.fn_actor_has_permission(p_tenant_id, v_current_uid, 'tenant:invitations:read') THEN
    RAISE EXCEPTION 'INSUFFICIENT_TENANT_PERMISSIONS: tenant:invitations:read permission required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    o.id AS outbox_id,
    o.status,
    o.attempt_count,
    o.max_attempts,
    o.last_error_code,
    o.last_error_redacted,
    o.sent_at
  FROM public.auth_email_outbox o
  WHERE o.tenant_id = p_tenant_id
    AND o.invitation_id = p_invitation_id
    AND o.kind = 'TENANT_INVITATION'
  ORDER BY o.created_at DESC
  LIMIT 1;
END;
$$;

ALTER FUNCTION public.fn_tenant_get_invitation_outbox_status(UUID, UUID) OWNER TO ft360_migrator;
REVOKE ALL ON FUNCTION public.fn_tenant_get_invitation_outbox_status(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_tenant_get_invitation_outbox_status(UUID, UUID) TO ft360_app;
