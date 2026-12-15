# P3-02CD Entitlement Overrides

- `GET /api/v1/workspace/entitlements/overrides` (`TenantMembershipGuard` + `TenantPermissionGuard` + `tenant:organization:read`)
- `POST /api/v1/workspace/entitlements/overrides` (`TenantMembershipGuard` + `PlatformSuperAdminGuard` + `withPlatformAdminTransaction`)
- `POST /api/v1/workspace/entitlements/overrides/:overrideId/revoke` (`TenantMembershipGuard` + `PlatformSuperAdminGuard` + `withPlatformAdminTransaction`)
- Mutations run inside `EntitlementEvaluationService.executeEntitlementMutation`, emit `platform.entitlement.override_created.v1` / `platform.entitlement.override_revoked.v1` to `platform_event_outbox`, and invalidate Redis post-commit.
- `SUSPENDED` subscriptions continue to block permissive overrides.
