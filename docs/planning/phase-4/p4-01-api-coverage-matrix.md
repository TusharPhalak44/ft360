# P4-01 API Coverage Matrix

| UI Feature | Backend Endpoint | Status |
|---|---|---|
| Overview / Context | `GET /auth/me`, `GET /workspace/entitlements/seats` | Integrated |
| Members & Invites | `GET /workspace/memberships`, `GET /workspace/invitations`, `POST /workspace/invitations` | Integrated |
| Roles & Permissions | `GET /workspace/roles`, `GET /workspace/permissions` | Integrated |
| Module Catalog | `GET /catalog/modules`, `GET /catalog/plans` | Integrated |
| Subscription | `GET /workspace/subscriptions/current`, `GET /workspace/subscriptions/history`, `POST /workspace/subscriptions/renew`, `POST /workspace/subscriptions/cancel` | Integrated |
| Entitlements & Overrides | `GET /workspace/entitlements`, `GET /workspace/entitlements/overrides`, `POST /workspace/entitlements/overrides` | Integrated |
| Usage & Seats | `GET /workspace/entitlements/usage`, `POST /workspace/entitlements/usage/record`, `GET /workspace/entitlements/seats` | Integrated |
| Platform Activity | `GET /auth/audit-logs` | Integrated |
