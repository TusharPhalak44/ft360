# P4-01R Security Validation

- **Platform Control Plane:** All `/api/v1/platform/*` endpoints enforce `PlatformSuperAdminGuard` (`activeTenantId === null` + `is_platform_super_admin = TRUE` in PostgreSQL).
- **Tenant Provisioning:** `PlatformTenantsService.createTenant` scopes tenant-owned inserts (`tenant_memberships`, `roles`, `role_permissions`, `user_role_assignments`, `subscriptions`, `subscription_items`) with `withPlatformAdminTransaction(actorUserId, ..., tenant.id)` to satisfy `FORCE RLS`.
- **Zero ORM:** `npm run check:no-orm` passes with 0 ORM packages.
