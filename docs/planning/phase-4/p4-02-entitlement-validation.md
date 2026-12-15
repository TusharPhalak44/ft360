# P4-02 Entitlement Validation

- `ModuleEntitlementGuard` (`@RequireModule('hrms')`) and `FeatureEntitlementGuard` (`@RequireFeature(...)`) enforce module and feature entitlements independently of RBAC.
- `UsageMeteringService.assertSeatAvailableInTx` enforces seat caps during invitation creation.
