-- =============================================================================
-- Migration: 0017_p3_subscriptions_and_entitlements (DOWN)
-- =============================================================================

DROP TABLE IF EXISTS public.subscription_history;
DROP TABLE IF EXISTS public.entitlement_overrides;
DROP TABLE IF EXISTS public.organization_entitlements;
DROP TABLE IF EXISTS public.subscription_addons;
DROP TABLE IF EXISTS public.subscription_items;
DROP TABLE IF EXISTS public.subscriptions;
