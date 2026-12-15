# P3-02B Security & Transaction Review

1. **Tenant Isolation & RLS:** Every subscription, item, add-on, history, entitlement snapshot, and outbox query executes inside `TenantTransactionManager.withVerifiedMemberTransaction(ctx, ...)` with `FORCE ROW LEVEL SECURITY`. Cross-tenant `GET` / mutation requests return `404 SUBSCRIPTION_NOT_FOUND`.
2. **RBAC Separation:** Read routes require `tenant:organization:read`; all lifecycle mutations require `tenant:organization:manage`. Purchasing a module never grants business-module RBAC permissions to users.
3. **Concurrency & Locking:** Mutations acquire a row lock (`SELECT ... FOR UPDATE`) AND enforce optimistic locking (`WHERE version = $expectedVersion`), throwing `409 SUBSCRIPTION_VERSION_CONFLICT` on concurrent edits.
4. **Atomic Transaction Boundary:** Subscription row update, item/add-on updates, `subscription_history` insert, `organization_entitlements.entitlement_version` increment (`executeEntitlementMutation`), and `platform_event_outbox` insert all commit or roll back together.
5. **Post-Commit Cache Invalidation:** `evaluator.invalidateCache(tenantId)` runs only after the PostgreSQL transaction commits; even if Redis invalidation fails, version-checked reads prevent stale authorization.
6. **Zero New Migrations:** Migrations `0001`–`0018` remain untouched; `0017` and `0012` schemas support all P3-02B operations cleanly.
