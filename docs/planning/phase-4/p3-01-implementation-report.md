# P3-01 Implementation Report
## Catalog, Plans & Entitlement Foundation

**Branch:** `feature/platform-p3-01-subscription-schema`
**Baseline (`origin/development`):** `78ac4433258120d03a11a63377899903788f8020`

---

## 1. Implemented Components

### A. Shared Types (`packages/shared-types/src/entitlements/index.ts`)
- Exported `ModuleCatalogItem`, `FeatureCatalogItem`, `PlanDefinition`, `EffectiveModuleEntitlement`, `EffectiveFeatureEntitlement`, `EffectiveQuotaEntitlement`, `EffectiveEntitlementsSnapshot`, and lifecycle/plan/override enums via `packages/shared-types/src/index.ts`.

### B. Migrations (`0016`–`0018`)
- `db/migrations/0016_p3_catalog_and_plans.{up,down}.sql`: `module_catalog` (seeded with `core` + 14 modules), `feature_catalog`, `plans`, `plan_modules`, `plan_features`, `addons`.
- `db/migrations/0017_p3_subscriptions_and_entitlements.{up,down}.sql`: `subscriptions` (with optimistic `version`), `subscription_items` (per-module lifecycle + partial unique index), `subscription_addons`, `organization_entitlements`, `entitlement_overrides`, `subscription_history`.
- `db/migrations/0018_p3_usage_metering_and_worker_sweeps.{up,down}.sql`: `usage_meters`, `usage_records`, `billing_events` (`UNIQUE(provider, external_event_id)`), and `fn_worker_sweep_expired_subscriptions` (restricted to `ft360_worker` / `ft360_migrator`).

### C. Backend Platform Entitlements (`apps/api/src/platform/entitlements/`)
- `CatalogRepository`: Unscoped/authenticated reads of active modules, features, plans, plan mappings, and add-ons.
- `SubscriptionRepository`: Tenant-scoped subscription, item, add-on, override, optimistic-lock update, lightweight `getStoredEntitlementVersion` PK/lateral check, snapshot upsert, and idempotent `billing_events` persistence.
- `EntitlementEvaluationService`:
  - Deterministic precedence (`Core < Plan / All-Access < Subscription Items < Add-ons < Overrides`) with injectable `now` clock.
  - Time-boundary enforcement: `TRIALING` requires `trialEndsAt > now`; `PAST_DUE` requires non-null `graceEndsAt > now`; expired parent subscriptions disable items and add-ons even before background worker sweeps; `SUSPENDED` subscriptions block permissive overrides (`ENABLE_MODULE`, `SET_FEATURE`, `SET_SEAT_LIMIT`, `SET_QUOTA`).
  - Version-checked Redis/PostgreSQL consistency: `getEffectiveEntitlements` checks `organization_entitlements.entitlement_version` and live `trial_ends_at`/`grace_ends_at` in PostgreSQL via `getStoredEntitlementVersion` on every read; stale Redis versions, missing PostgreSQL snapshots, or cross-tenant payloads never grant access; PostgreSQL failure fails closed.
  - Bounded staleness & invalidation contract: `executeEntitlementMutation(tx, tenantId, mutate)` runs subscription mutations + `recomputeAndPersistSnapshot` atomically in one transaction; `invalidateCache(tenantId)` runs post-commit (returning `boolean`), and even if Redis invalidation fails, zero stale authorization occurs because reads validate `entitlementVersion` against PostgreSQL.
- `PlatformEntitlementsModule`: Wired into `AppModule`.

---

## 2. Known Limitations & Decisions Deferred to P3-02+
- **Deferred to P3-02:** HTTP controllers/DTOs (`/api/v1/catalog/*`, `/api/v1/workspace/entitlements`), `@RequireModule(...)` (`ModuleEntitlementGuard`), and `@RequireFeature(...)` (`FeatureEntitlementGuard`).
- **Deferred to P3-03/04:** Subscription lifecycle endpoints (upgrade, downgrade, partial cancel, reactivate), P2 domain event emission (`subscription.*`, `entitlement.*`), seat-cap hooks in `tenant-invitations`, and PSP webhook adapters.
