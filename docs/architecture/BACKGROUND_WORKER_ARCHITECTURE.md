# Background Worker Architecture (Platform P2)

## 1. Dedicated Worker Entrypoint
- `apps/api/src/worker.ts` boots `WorkerModule` (`apps/api/src/worker.module.ts`) as a standalone NestJS application context (`NestFactory.createApplicationContext`), compiled to `dist/worker.js`.
- HTTP API instances (`apps/api/src/main.ts` -> `AppModule`) import `PlatformEventsModule` (publisher/repositories/registry) and **never** import `PlatformEventsWorkerModule` or `OutboxRelayWorkerService`.

## 2. Outbox Relay & BullMQ Maintenance
- `OutboxRelayWorkerService` (`apps/api/src/platform/events/outbox-relay.worker.ts`) polls `EventDispatcher.pollAndDispatchBatch` using lease-based `FOR UPDATE SKIP LOCKED` claiming, safe for multiple worker replicas.
- `ScheduledMaintenanceProcessor` processes BullMQ jobs on `platform-scheduled-maintenance`, including the repeatable `expire-stale-invitations` job.
- `ScheduledInvitationExpiryService` invokes `public.fn_tenant_expire_stale_invitations` (from Migration 0010) inside an isolated transaction with `set_config('app.is_super_admin', 'true', true)` and full session cleanup on exit.

## 3. Health & Graceful Shutdown
- On startup, `worker.ts` verifies both `DatabasePoolService.getHealth()` (confirming non-superuser, non-`BYPASSRLS` role `ft360_app`) and `RedisService.getHealth()`.
- `SIGTERM` and `SIGINT` handlers trigger `app.close()`, allowing `OutboxRelayWorkerService.onModuleDestroy` to clear timers and await any in-flight poll cycle before exiting.
