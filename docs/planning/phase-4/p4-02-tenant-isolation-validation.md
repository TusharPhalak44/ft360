# P4-02 Tenant Isolation Validation

- All 22+ tenant-owned tables enforce `FORCE ROW LEVEL SECURITY` via `app.current_tenant_id`.
- `PlatformTenantsService.createTenant` scopes tenant-owned inserts with `withPlatformAdminTransaction(actorUserId, ..., tenant.id)`.
- Cross-tenant isolation verified across 20 integration suites in CI.
