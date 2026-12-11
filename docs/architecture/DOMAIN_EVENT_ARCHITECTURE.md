# Domain Event Architecture (Platform P2)

## 1. Purpose
FunnelTrack360 uses an **Enterprise Modular Monolith with Service-Ready Module Boundaries and Event-Driven Internal Communication**. Business modules communicate asynchronously through versioned domain events without direct cross-module repository imports or cross-module SQL table access.

## 2. Canonical Event Envelope
Defined in `packages/shared-types/src/events/domain-event.ts`:
- `eventId`: UUID
- `eventType`: `<domain>.<aggregate>.<action>.v<version>` (enforced by `DOMAIN_EVENT_NAME_REGEX`)
- `eventVersion`: Positive integer matching the `.v<version>` suffix
- `tenantId`: Tenant UUID (mandatory for tenant isolation)
- `organizationId`: Optional organization UUID
- `aggregateType` & `aggregateId`: Domain aggregate identifier
- `occurredAt`: ISO-8601 UTC timestamp
- `producerModule`: Emitting module name
- `correlationId` & optional `causationId`: Distributed tracing & audit lineage
- `payload` & `metadata`: JSON objects validated at runtime

## 3. Contract Validation & Versioning
`packages/shared-types/src/events/event-contracts.ts` defines `EVENT_CONTRACT_REGISTRY` and `validateDomainEventEnvelope()`.
- `PlatformDomainEventPublisher.publishInTransaction` validates every envelope before writing to the outbox (`InvalidDomainEventContractError`).
- `EventDispatcher.dispatchOutboxRecord` validates every claimed event before invoking registered consumers.
- Breaking payload changes require a new versioned event name (e.g. `.v2`), while non-breaking additions preserve backward compatibility.

## 4. Module Boundaries
- Shared event infrastructure resides in `apps/api/src/platform/events/`.
- ESLint (`eslint.config.mjs`) forbids `apps/api/src/platform/**/*.ts` from importing `modules/**` and forbids HTTP modules (`apps/api/src/modules/**/*.ts`, `app.module.ts`) from importing worker entrypoints or `OutboxRelayWorkerService`.
