# P3-02B Subscription Lifecycle Architecture

## 1. Overview
P3-02B implements the operational subscription lifecycle application service, domain state machine, repository persistence, workspace REST endpoints, and transactional domain event publication on top of `origin/development` (`e5cde6ba38a3f01a8c2d5b370bd226a4493933d8`).

## 2. Module Boundaries
- **Platform Entitlements (`apps/api/src/platform/entitlements/`):**
  - `subscription-lifecycle.domain.ts`: Pure state-transition assertions (`TRIALING`, `ACTIVE`, `PAST_DUE`, `SUSPENDED`, `CANCELLED`, `EXPIRED`) and billing-period calculations (`MONTHLY`, `ANNUAL`, `CUSTOM`).
  - `subscription.repository.ts`: Parameterized native-SQL queries (`FORCE RLS`) for subscriptions, items, add-ons, history, and idempotency lookup.
  - `subscription-lifecycle.service.ts`: Transaction-safe orchestration using `TenantTransactionManager.withVerifiedMemberTransaction`, `EntitlementEvaluationService.executeEntitlementMutation`, and `PlatformDomainEventPublisher.publishInTransaction`, followed by post-commit `invalidateCache(tenantId)`.
  - `PlatformEntitlementsModule` imports `PlatformEventsModule` (platform-to-platform dependency; zero imports from `src/modules/*`).
- **Workspace Subscriptions API (`apps/api/src/modules/workspace-entitlements/`):**
  - `workspace-subscriptions.dto.ts` & `workspace-subscriptions.controller.ts` (`/api/v1/workspace/subscriptions`).

## 3. Event Contracts (`packages/shared-types/src/events/event-contracts.ts`)
Registered 10 versioned event contracts (`v1`) in `EVENT_CONTRACT_REGISTRY`:
- `platform.subscription.created.v1`
- `platform.subscription.activated.v1`
- `platform.subscription.renewed.v1`
- `platform.subscription.upgraded.v1`
- `platform.subscription.downgraded.v1`
- `platform.subscription.cancelled.v1`
- `platform.subscription.item_cancelled.v1`
- `platform.subscription.suspended.v1`
- `platform.subscription.reactivated.v1`
- `platform.subscription.expired.v1`
