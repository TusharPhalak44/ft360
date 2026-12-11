# Transactional Outbox Architecture (Platform P2)

## 1. Database Schema (`Migration 0012`)
`db/migrations/0012_platform_event_outbox_and_inbox.up.sql` introduces two `FORCE ROW LEVEL SECURITY` tables owned by `ft360_migrator`:

1. `public.platform_event_outbox`
   - Stores validated `DomainEventEnvelope` records in the same PostgreSQL transaction (`QueryExecutor`) as the domain mutation.
   - Status lifecycle: `PENDING` -> `PROCESSING` -> `PUBLISHED` | `DEAD_LETTERED`.
   - Supports lease tracking (`lease_owner`, `lease_expires_at`), retry backoff (`attempt_count`, `max_attempts`, `available_at`), and failure diagnostics (`last_error_code`, `last_error_message`).
2. `public.platform_event_inbox`
   - Tracks per-consumer delivery idempotency keyed by `(event_id, consumer_name)`.
   - Status lifecycle: `PROCESSING` -> `PROCESSED` | `FAILED`.

## 2. PostgreSQL RLS & Security Routines
- `ft360_app` direct table queries are strictly tenant-scoped (`tenant_id = public.app_current_tenant_id() OR public.app_is_super_admin()`).
- Cross-tenant worker claiming, completion, failure backoff, dead-lettering, replay, and inbox state transitions execute through `SECURITY DEFINER` functions with `SET search_path = pg_catalog, public, pg_temp`:
  - `fn_platform_claim_outbox_events` (`FOR UPDATE SKIP LOCKED` + expired lease reclamation)
  - `fn_platform_mark_outbox_published`
  - `fn_platform_mark_outbox_failed`
  - `fn_platform_replay_outbox_event`
  - `fn_platform_begin_event_consumption`
  - `fn_platform_complete_event_consumption`
  - `fn_platform_fail_event_consumption`

## 3. Delivery Guarantees
- **At-least-once outbox relay**: `OutboxRepository.claimBatch` + `EventDispatcher.dispatchOutboxRecord`.
- **Consumer failure isolation**: Each `EventConsumer` is executed independently; one consumer failure does not block sibling consumers and records `FAILED` only for the failing consumer.
- **Idempotency**: Subsequent retries skip consumers already marked `PROCESSED` in `platform_event_inbox` (`ALREADY_PROCESSED`).
- **Backoff & Replay**: Retries use exponential backoff (`computeExponentialBackoffSeconds`), transition to `DEAD_LETTERED` at `max_attempts`, and can be replayed via `fn_platform_replay_outbox_event`.
