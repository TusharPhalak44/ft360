# P3-02A Entitlement Guard Architecture

## 1. Decorators (`entitlement.decorators.ts`)
- `@RequireModule(moduleCode: string)` — Attaches normalized lowercase `ft360:requiredModule` metadata.
- `@RequireFeature(featureKey: string)` — Attaches normalized lowercase `ft360:requiredFeature` metadata.

## 2. Authorization Pipeline & Guard Execution Order
1. `UntrustedTenantInputGuard` (global `APP_GUARD`)
2. `JwtAuthGuard` (global `APP_GUARD`)
3. `CsrfProtectionGuard` (global `APP_GUARD`)
4. `TenantMembershipGuard` (route `@UseGuards`) — verifies active membership and populates `req.tenantContext`
5. `ModuleEntitlementGuard` (route `@UseGuards`) — checks `snapshot.modules[moduleKey]?.enabled === true`
6. `FeatureEntitlementGuard` (route `@UseGuards`) — checks active `feature_catalog` registration, parent module entitlement, and `snapshot.features[featureKey]?.enabled === true`
7. `TenantPermissionGuard` / `TenantAdminGuard` (route `@UseGuards`) — enforces RBAC independently
8. PostgreSQL `TenantTransactionManager` (`FORCE RLS`)

## 3. Core Platform Exemption
Routes without `@RequireModule(...)` (auth, catalog discovery, workspace membership/roles/entitlements overview) pass through `ModuleEntitlementGuard` without requiring a paid module subscription.

## 4. Error Codes
- `MISSING_OR_INVALID_AUTH_SESSION` (`401`)
- `SUBSCRIPTION_SUSPENDED` (`403`)
- `SUBSCRIPTION_EXPIRED_OR_INACTIVE` (`403`)
- `MODULE_NOT_ENTITLED` (`403`)
- `FEATURE_NOT_FOUND_OR_INACTIVE` (`403`)
- `PARENT_MODULE_NOT_ENTITLED` (`403`)
- `FEATURE_NOT_ENTITLED` (`403`)
