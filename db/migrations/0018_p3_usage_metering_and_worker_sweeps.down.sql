-- =============================================================================
-- Migration: 0018_p3_usage_metering_and_worker_sweeps (DOWN)
-- =============================================================================

DROP FUNCTION IF EXISTS public.fn_worker_sweep_expired_subscriptions(INTEGER);
DROP TABLE IF EXISTS public.billing_events;
DROP TABLE IF EXISTS public.usage_records;
DROP TABLE IF EXISTS public.usage_meters;
