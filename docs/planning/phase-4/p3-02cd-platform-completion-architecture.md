# P3-02CD Platform Completion Architecture

- **Baseline (`origin/development`):** `090100c22c9b899e1b6ee29ec4621dea44f76f3b` (PR #24 merged)
- **Branch:** `feature/platform-p3-02cd-platform-completion`
- **P3-02C:** `ScheduledSubscriptionLifecycleService` in `apps/api/src/platform/events/` executing `fn_worker_sweep_expired_subscriptions` via `WorkerTransactionHelper` (`ft360_worker`).
- **P3-02D:** `EntitlementOverrideService` and `UsageMeteringService` in `apps/api/src/platform/entitlements/`, exposed via `WorkspaceEntitlementControlsController` (`/api/v1/workspace/entitlements/{overrides,usage,seats}`), with seat-cap enforcement wired into `TenantInvitationsService` via `@Optional() UsageMeteringService`.
- **Event Contracts:** Added `platform.entitlement.override_created.v1`, `platform.entitlement.override_revoked.v1`, and `platform.usage.threshold_crossed.v1` to `packages/shared-types/src/events/event-contracts.ts`.
