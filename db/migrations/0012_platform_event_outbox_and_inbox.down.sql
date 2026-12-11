-- =============================================================================
-- Migration: 0012_platform_event_outbox_and_inbox (DOWN)
-- =============================================================================

DROP FUNCTION IF EXISTS public.fn_platform_fail_event_consumption(UUID, VARCHAR, VARCHAR, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_complete_event_consumption(UUID, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_begin_event_consumption(UUID, UUID, VARCHAR, VARCHAR, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_replay_outbox_event(UUID);
DROP FUNCTION IF EXISTS public.fn_platform_mark_outbox_failed(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER);
DROP FUNCTION IF EXISTS public.fn_platform_mark_outbox_published(UUID, VARCHAR);
DROP FUNCTION IF EXISTS public.fn_platform_claim_outbox_events(VARCHAR, INTEGER, INTEGER);

DROP TRIGGER IF EXISTS trg_platform_event_inbox_updated_at ON public.platform_event_inbox;
DROP TABLE IF EXISTS public.platform_event_inbox;

DROP TRIGGER IF EXISTS trg_platform_event_outbox_updated_at ON public.platform_event_outbox;
DROP TABLE IF EXISTS public.platform_event_outbox;
