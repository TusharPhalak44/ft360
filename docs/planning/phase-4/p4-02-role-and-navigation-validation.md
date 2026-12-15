# P4-02 Role & Navigation Validation

- **Platform Super Admin:** `PlatformSuperAdminGuard` enforces `activeTenantId === null` + `is_platform_super_admin = TRUE`; `/platform` renders `platform-denied-banner` (`PLATFORM_SUPER_ADMIN_REQUIRED`) for ordinary users.
- **Tenant Admin:** `TenantMembershipGuard` + `TenantPermissionGuard` enforce `tenant:*` permissions on `/workspace/admin`.
- **Tenant Employee:** `/workspace` dynamically renders only entitled modules.
