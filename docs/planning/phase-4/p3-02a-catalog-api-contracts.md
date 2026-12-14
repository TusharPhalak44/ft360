# P3-02A Catalog & Effective Entitlements API Contracts

## 1. Global Catalog Read APIs (`CatalogController`, `/api/v1/catalog/*`)
Protected by global `JwtAuthGuard` (requires authenticated session; returns `401` if unauthenticated). Does **not** require a tenant to own a module to inspect catalog offerings (`tenant_id IS NULL` for plans; `module_catalog` / `feature_catalog` global `SELECT` policy).

- `GET /api/v1/catalog/modules?limit=50&offset=0` — Paginated active modules (`PublicCatalogModuleDto[]`).
- `GET /api/v1/catalog/modules/:moduleCode` — Validates `^[a-z0-9][a-z0-9_-]{0,63}$` (`400 INVALID_MODULE_CODE` / `404 CATALOG_MODULE_NOT_FOUND`), returns module + active `features`.
- `GET /api/v1/catalog/features?moduleCode=&limit=50&offset=0` — Paginated active features (`PublicCatalogFeatureDto[]`).
- `GET /api/v1/catalog/plans?limit=50&offset=0` — Paginated active global plans (`PublicCatalogPlanDto[]`, internal `tenantId`/`isActive` excluded).
- `GET /api/v1/catalog/plans/:planId` — Validates UUID (`400` / `404 CATALOG_PLAN_NOT_FOUND`), returns plan + `modules` + `features`.

## 2. Workspace Effective Entitlements (`WorkspaceEntitlementsController`, `/api/v1/workspace/entitlements`)
Protected by global `JwtAuthGuard` + `TenantMembershipGuard` and executed inside `TenantTransactionManager.withVerifiedMemberTransaction` (`FORCE RLS`).
- Uses `EntitlementEvaluationService.getEffectiveEntitlements` (PostgreSQL + version-checked Redis cache).
- Returns `tenantId`, `entitlementVersion`, `subscriptionStatus`, `trialEndsAt`, `graceEndsAt`, `currentPeriodEnd`, `computedAt`, `activeModules`, `inactiveModules`, `modules` (`accessState`: `ACTIVE | NOT_SUBSCRIBED | INACTIVE_OR_EXPIRED | SUSPENDED | CANCELLED`), `features` (`accessState`: `INCLUDED | NOT_INCLUDED | BLOCKED_BY_SUBSCRIPTION`), and `quotas`.
