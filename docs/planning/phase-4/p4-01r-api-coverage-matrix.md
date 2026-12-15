# P4-01R API Coverage Matrix

| Experience | Feature | Endpoint | Method | Status |
|---|---|---|---|---|
| Platform (`/platform`) | Overview metrics | `/api/v1/platform/summary` | GET | Implemented & Integrated |
| Platform (`/platform`) | Tenant directory | `/api/v1/platform/tenants` | GET | Implemented & Integrated |
| Platform (`/platform`) | Create tenant wizard | `/api/v1/platform/tenants` | POST | Implemented & Integrated |
| Platform (`/platform`) | Activate/Suspend tenant | `/api/v1/platform/tenants/:id/status` | POST | Implemented & Integrated |
| Platform (`/platform`) | Users & Subscriptions | `/api/v1/platform/users`, `/api/v1/platform/subscriptions` | GET | Implemented & Integrated |
| Platform (`/platform`) | Plans, Modules, Features | `/api/v1/catalog/{plans,modules,features}` | GET | Integrated |
| Tenant Admin (`/workspace/admin`) | Members & Invitations | `/api/v1/workspace/memberships`, `/api/v1/workspace/invitations` | GET, POST | Integrated |
| Tenant Admin (`/workspace/admin`) | Roles & Permissions | `/api/v1/workspace/roles`, `/api/v1/workspace/permissions` | GET, POST | Integrated |
| Tenant Admin (`/workspace/admin`) | Subscription & Usage | `/api/v1/workspace/subscriptions/current`, `/api/v1/workspace/entitlements/{seats,usage}` | GET | Integrated |
| Workspace (`/workspace`) | Entitled modules | `/api/v1/workspace/entitlements` | GET | Integrated |
