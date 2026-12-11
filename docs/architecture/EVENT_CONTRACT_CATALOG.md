# Domain Event Contract Catalog (Platform P2)

All domain events are defined in `packages/shared-types/src/events/event-contracts.ts` (`EVENT_CONTRACT_REGISTRY`) and follow `<domain>.<aggregate>.<action>.v<version>`.

| Event Type | Version | Producer Module | Aggregate Type | Description |
| --- | --- | --- | --- | --- |
| `tenant.membership.invited.v1` | `1` | `tenant-invitations` | `tenant_invitation` | Emitted when a workspace invitation is issued or re-issued. |
| `tenant.membership.activated.v1` | `1` | `tenant-invitations` | `tenant_membership` | Emitted when an invited or pending tenant membership becomes active. |
| `tenant.membership.status_changed.v1` | `1` | `tenant-memberships` | `tenant_membership` | Emitted when a tenant membership transitions status (`ACTIVE`, `SUSPENDED`, `REVOKED`). |
| `tenant.membership.left.v1` | `1` | `tenant-memberships` | `tenant_membership` | Emitted when a member voluntarily leaves a workspace. |
| `tenant.ownership.transferred.v1` | `1` | `tenant-memberships` | `tenant` | Emitted when workspace primary ownership is transferred. |
| `tenant.invitation.expired.v1` | `1` | `tenant-invitations` | `tenant_invitation` | Emitted when scheduled maintenance sweeps expired workspace invitations. |
| `tenant.role.assigned.v1` | `1` | `roles` | `tenant_membership` | Emitted when role assignments for a tenant membership are replaced. |
| `platform.system.ping.v1` | `1` | `platform-events` | `platform_probe` | Internal platform diagnostic event for verifying outbox and worker delivery. |
