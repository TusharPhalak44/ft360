-- =============================================================================
-- Migration: 0014_platform_worker_identity_separation (DOWN)
-- =============================================================================

REVOKE SELECT ON public.schema_migrations FROM ft360_worker;
REVOKE EXECUTE ON FUNCTION public.app_current_user_id() FROM ft360_worker;
REVOKE EXECUTE ON FUNCTION public.app_current_tenant_id() FROM ft360_worker;
REVOKE EXECUTE ON FUNCTION public.app_is_super_admin() FROM ft360_worker;
REVOKE EXECUTE ON FUNCTION public.fn_tenant_expire_stale_invitations(UUID, INTEGER) FROM ft360_worker;

REVOKE ALL ON FUNCTION public.fn_platform_claim_outbox_events(VARCHAR, INTEGER, INTEGER) FROM ft360_worker;
REVOKE ALL ON FUNCTION public.fn_platform_mark_outbox_published(UUID, VARCHAR) FROM ft360_worker;
REVOKE ALL ON FUNCTION public.fn_platform_mark_outbox_failed(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER) FROM ft360_worker;
REVOKE ALL ON FUNCTION public.fn_platform_replay_outbox_event(UUID) FROM ft360_worker;
REVOKE ALL ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, INTEGER) FROM ft360_worker;
REVOKE ALL ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR, VARCHAR, UUID) FROM ft360_worker;
REVOKE ALL ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, UUID, VARCHAR, VARCHAR) FROM ft360_worker;

CREATE OR REPLACE FUNCTION public.app_is_platform_worker()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(current_setting('app.is_platform_worker', true) = 'true', false);
$$;

REVOKE ALL ON FUNCTION public.app_is_platform_worker() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_is_platform_worker() TO ft360_app;

GRANT EXECUTE ON FUNCTION public.fn_platform_claim_outbox_events(VARCHAR, INTEGER, INTEGER) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_mark_outbox_published(UUID, VARCHAR) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_mark_outbox_failed(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_replay_outbox_event(UUID) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, INTEGER) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_complete_event_consumption(UUID, VARCHAR, VARCHAR, UUID) TO ft360_app;
GRANT EXECUTE ON FUNCTION public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, UUID, VARCHAR, VARCHAR) TO ft360_app;
