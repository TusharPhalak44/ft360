# P4-01R Tenant Business Workspace Report (`/workspace`)

Implemented in [page.tsx](file:///C:/Users/Nakshtra/OneDrive/Desktop/FT360/ft360/apps/web/src/app/workspace/page.tsx) using `EnterpriseShell`:
- **Entitlement-Aware Sidebar:** Dynamically renders only modules with active organization entitlements (`GET /api/v1/workspace/entitlements`).
- **Workspace Home:** Displays subscribed module cards and organization context.
- **Module Landing Views:** Clearly identifies active entitlement status without fabricating unimplemented business workflows.
