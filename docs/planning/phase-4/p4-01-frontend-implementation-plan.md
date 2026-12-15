# P4-01 Frontend Implementation Plan

## Objective
Implement a unified internal Platform Administration & Functional Testing UI at `/workspace/testing` in `apps/web` that exercises real backend APIs without mock data or frontend authorization bypasses.

## Architecture
- **API Client (`apps/web/src/lib/api/platform-client.ts`):** Reuses `getApiBaseUrl()`, `readBrowserCsrfCookie()`, and `ApiClientError` from `client.ts` with `credentials: 'include'`.
- **Unified Testing Console (`apps/web/src/app/workspace/testing/page.tsx`):** Tabbed interface covering:
  1. Platform Overview
  2. Organization & Members (Directory, Invitations, Status, Ownership Transfer)
  3. Roles & Permissions (Roles, Permissions, Custom Role Creation/Editing)
  4. Module Catalog (Modules, Features, Plans)
  5. Subscription Management (Current, History, Subscribe, Upgrade, Downgrade, Cancel, Renew, Reactivate, Suspend)
  6. Entitlements & Overrides (Effective Entitlements, Super-Admin Overrides Create/Revoke)
  7. Usage & Seats (Seat Summary, Usage Meters, Record Usage)
  8. Platform Activity (Auth Audit Logs)
- **Navigation:** Link `/workspace/testing` from `/workspace`.
