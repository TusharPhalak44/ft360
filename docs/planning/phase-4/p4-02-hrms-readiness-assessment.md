# P4-02 HRMS Module Readiness Assessment

1. **Directory & Ownership:** `apps/api/src/modules/hrms/` (controllers, services, repositories, DTOs).
2. **Database & Isolation:** New `hrms_*` tables in `public` schema with `tenant_id UUID NOT NULL`, `FORCE ROW LEVEL SECURITY`, and `TenantTransactionManager.withTenantTransaction`.
3. **Permissions & Entitlements:** `@UseGuards(TenantMembershipGuard, ModuleEntitlementGuard, TenantPermissionGuard)` + `@RequireModule('hrms')`.
4. **Domain Events:** Publish `hrms.*` events via `PlatformDomainEventPublisher.publishInTransaction`.
5. **Frontend Routes:** `apps/web/src/app/workspace/hrms/` integrated into `/workspace` sidebar.
6. **Independence:** HRMS requires only Core Platform (`auth`, `tenants`, `entitlements`, `events`), never CRM/Sales.
