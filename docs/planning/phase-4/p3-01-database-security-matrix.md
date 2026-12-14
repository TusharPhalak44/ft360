# P3-01 Database Security Matrix

All 15 tables introduced across Migrations `0016`–`0018` are owned by `ft360_migrator`, have `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`, and preserve `0` superuser/`BYPASSRLS` grants.

| Table | Classification | Owner | RLS Policy Strategy | `ft360_app` Grants | `ft360_worker` Grants |
| --- | --- | --- | --- | --- | --- |
| `module_catalog` | Platform Global | `ft360_migrator` | `SELECT`: `true`; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` (RLS blocks non-super-admin writes) | `SELECT` |
| `feature_catalog` | Platform Global | `ft360_migrator` | `SELECT`: `true`; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` (RLS blocks non-super-admin writes) | `SELECT` |
| `plans` | Platform Global / Custom | `ft360_migrator` | `SELECT`: `tenant_id IS NULL OR tenant_id = app_current_tenant_id() OR app_is_super_admin()`; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` | `SELECT` |
| `plan_modules` | Platform Global | `ft360_migrator` | Inherits `plans` visibility; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` | `SELECT` |
| `plan_features` | Platform Global | `ft360_migrator` | Inherits `plans` visibility; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` | `SELECT` |
| `addons` | Platform Global | `ft360_migrator` | `SELECT`: `true`; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` | `SELECT` |
| `subscriptions` | Tenant-Owned | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT, UPDATE` | None |
| `subscription_items` | Tenant-Owned | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT, UPDATE` | None |
| `subscription_addons` | Tenant-Owned | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT, UPDATE` | None |
| `organization_entitlements` | Tenant-Owned | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT, UPDATE` | None |
| `entitlement_overrides` | Tenant-Owned | `ft360_migrator` | `SELECT`: tenant/super-admin; Writes: `app_is_super_admin()` | `SELECT, INSERT, UPDATE` | None |
| `subscription_history` | Tenant-Owned (Append-Only) | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT` | None |
| `usage_meters` | Tenant-Owned | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT, UPDATE` | None |
| `usage_records` | Tenant-Owned (Append-Only) | `ft360_migrator` | `tenant_id = app_current_tenant_id() OR app_is_super_admin()` | `SELECT, INSERT` | None |
| `billing_events` | Platform Operational | `ft360_migrator` | `app_is_super_admin()` only (no tenant-equality RLS) | `SELECT, INSERT, UPDATE` (blocked for normal tenants) | None |

### Worker Routine Security (`0018`)
- `public.fn_worker_sweep_expired_subscriptions(INTEGER)`: Owned by `ft360_migrator`, `SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp`, enforces `session_user IN ('ft360_worker', 'ft360_migrator')`, `REVOKE ALL FROM PUBLIC, ft360_app`, `GRANT EXECUTE TO ft360_worker`.
