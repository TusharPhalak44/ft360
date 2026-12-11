# Platform P2 — Implementation Report
## Cross-Module Event Infrastructure & Platform Decoupling

### 1. Baseline & Branch
- **Branch:** `feature/platform-p2-event-infrastructure`
- **Base Commit (`origin/development`):** `3a33af791d762848a336ee456514e69ae51afa61`
- **Architecture:** Enterprise Modular Monolith with Service-Ready Module Boundaries, Native `pg` SQL (Zero ORM), `FORCE ROW LEVEL SECURITY`.

### 2. Implemented Deliverables

#### A. Shared Domain Event Contracts (`packages/shared-types/src/events/`)
- `domain-event.ts`: `DomainEventEnvelope`, `DomainEventMetadata`, `DOMAIN_EVENT_NAME_REGEX` (`<domain>.<aggregate>.<action>.v<version>`), `isValidDomainEventName`, `parseEventTypeVersion`.
- `event-contracts.ts`: `DOMAIN_EVENT_TYPES`, typed payload interfaces, `EVENT_CONTRACT_REGISTRY`, `validateDomainEventEnvelope`.
- Re-exported from `packages/shared-types/src/index.ts`.

#### B. Migration `0012` (`db/migrations/0012_platform_event_outbox_and_inbox.{up,down}.sql`)
- `public.platform_event_outbox` (`FORCE ROW LEVEL SECURITY`, owned by `ft360_migrator`, `ft360_app` tenant-scoped `SELECT`/`INSERT` and super-admin `UPDATE`).
- `public.platform_event_inbox` (`FORCE ROW LEVEL SECURITY`, unique `(event_id, consumer_name)`).
- `SECURITY DEFINER` routines (`SET search_path = pg_catalog, public, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO ft360_app`):
  - `fn_platform_claim_outbox_events` (`FOR UPDATE SKIP LOCKED` + lease recovery)
  - `fn_platform_mark_outbox_published`
  - `fn_platform_mark_outbox_failed` (exponential backoff & dead-lettering)
  - `fn_platform_replay_outbox_event`
  - `fn_platform_begin_event_consumption`
  - `fn_platform_complete_event_consumption`
  - `fn_platform_fail_event_consumption`

#### C. Platform Event Infrastructure & Worker (`apps/api/src/platform/events/`, `apps/api/src/worker.ts`)
- `PlatformEventsModule`: exports `PlatformDomainEventPublisher` (`DOMAIN_EVENT_PUBLISHER`), `OutboxRepository`, `IdempotencyRepository` (`EventDeliveryRepository`), `ConsumerRegistry`, `EventDispatcher` without starting background polling inside HTTP API instances (`AppModule`).
- `PlatformEventsWorkerModule` & `WorkerModule` (`apps/api/src/worker.ts`, `apps/api/src/worker.module.ts`): dedicated background worker entrypoint with `OutboxRelayWorkerService`, `ScheduledMaintenanceProcessor`, `ScheduledInvitationExpiryService` (reusing Migration `0010` `fn_tenant_expire_stale_invitations`), startup DB/Redis health checks, and `SIGTERM`/`SIGINT` graceful shutdown.

#### D. `AuthModule` Decoupling & ESLint Boundary Rules
- Removed `@Global()` from `apps/api/src/modules/auth/auth.module.ts` and added explicit `AuthModule` imports to `PlatformBoundaryModule`, `RolesModule`, `TenantInvitationsModule`, `TenantMembershipsModule`, `TenantRegistrationModule`, and `WorkspaceBoundaryModule`.
- Extended `eslint.config.mjs` to prevent `apps/api/src/modules/**/*.ts` and `app.module.ts` from importing worker entrypoints or `OutboxRelayWorkerService`.
