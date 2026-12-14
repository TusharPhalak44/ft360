-- =============================================================================
-- Migration: 0016_p3_catalog_and_plans (DOWN)
-- =============================================================================

DROP TABLE IF EXISTS public.addons;
DROP TABLE IF EXISTS public.plan_features;
DROP TABLE IF EXISTS public.plan_modules;
DROP TABLE IF EXISTS public.plans;
DROP TABLE IF EXISTS public.feature_catalog;
DROP TABLE IF EXISTS public.module_catalog;
