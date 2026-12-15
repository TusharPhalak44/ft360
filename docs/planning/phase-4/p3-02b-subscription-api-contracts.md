# P3-02B Subscription API Contracts (`/api/v1/workspace/subscriptions`)

All endpoints require `JwtAuthGuard` + `TenantMembershipGuard` + `TenantPermissionGuard` (`FORCE RLS` active).

| Method | Path | Permission | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/workspace/subscriptions` | `tenant:organization:read` | Paginated workspace subscriptions (`limit`, `offset`) |
| `GET` | `/api/v1/workspace/subscriptions/:subscriptionId` | `tenant:organization:read` | Subscription detail with items, add-ons, history, entitlementVersion |
| `POST` | `/api/v1/workspace/subscriptions` | `tenant:organization:manage` | Create subscription (trial or active, independent modules & add-ons) |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/activate` | `tenant:organization:manage` | Activate `TRIALING` or `PAST_DUE` subscription |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/renew` | `tenant:organization:manage` | Renew `ACTIVE` or `PAST_DUE` subscription (supports `idempotencyKey`) |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/upgrade` | `tenant:organization:manage` | Upgrade plan, add modules, or activate add-ons |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/downgrade` | `tenant:organization:manage` | Immediate or `PERIOD_END` downgrade (`pendingPlanId`), module removal, seat reduction |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/cancel` | `tenant:organization:manage` | Cancel subscription immediately or at period end |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/suspend` | `tenant:organization:manage` | Suspend subscription (blocks module/override access) |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/reactivate` | `tenant:organization:manage` | Reactivate `SUSPENDED` or pending-cancel subscription (rejects `EXPIRED`) |
| `POST` | `/api/v1/workspace/subscriptions/:subscriptionId/items/:itemId/cancel` | `tenant:organization:manage` | Cancel an individual module item without affecting sibling modules |

### Key Error Codes
- `ACTIVE_SUBSCRIPTION_ALREADY_EXISTS` (`409`)
- `SUBSCRIPTION_VERSION_CONFLICT` (`409`)
- `SUBSCRIPTION_EXPIRED_CANNOT_REACTIVATE` (`409`)
- `SUBSCRIPTION_NOT_FOUND` / `SUBSCRIPTION_ITEM_NOT_FOUND_OR_INACTIVE` (`404`)
- `INVALID_OR_INACTIVE_PLAN` / `INVALID_OR_INACTIVE_MODULE` / `INVALID_OR_INACTIVE_ADDON` (`400`)
- `INSUFFICIENT_TENANT_PERMISSIONS` (`403`)
